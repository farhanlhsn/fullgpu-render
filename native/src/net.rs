//! Una red neuronal pequeña, leída de un archivo .onnx y ejecutada en la CPU: lo justo para las que buscan caras y cosas (subjects.rs). Cada
//! fotograma va en un núcleo, así que una red no se reparte entre varios.

use anyhow::{anyhow, bail, ensure, Context, Result};
use std::collections::HashMap;

#[derive(Clone, Debug, PartialEq)]
pub struct Tensor {
    pub shape: Vec<usize>,
    pub data: Vec<f32>,
}

/// Lo que trae el archivo: pesos, o números enteros que dicen formas y recortes.
#[derive(Debug)]
enum Fixed {
    Floats(Tensor),
    Ints(Vec<i64>),
}

/// De dónde sale lo que entra en una capa.
#[derive(Clone, Copy, Debug)]
enum From {
    Fixed(usize),
    /// Lo que ha dado otra capa, y si nadie más lo va a usar.
    Made(usize, bool),
    Nothing,
}

#[derive(Debug, Default)]
struct Attributes(HashMap<String, Vec<i64>>);

#[derive(Debug)]
struct Layer {
    op: String,
    inputs: Vec<From>,
    output: usize,
    with: Attributes,
}

#[derive(Debug)]
pub struct Net {
    layers: Vec<Layer>,
    fixed: Vec<Fixed>,
    slots: usize,
    /// Los nombres de lo que da `run`, en su orden.
    pub outputs: Vec<String>,
    given: Vec<usize>,
}

// ---- El archivo: Protocol Buffers, de los que solo hacen falta unos pocos campos. ----

enum Value<'a> {
    Number(u64),
    Bytes(&'a [u8]),
}

struct Fields<'a>(&'a [u8]);

impl<'a> Fields<'a> {
    fn number(&mut self) -> Result<u64> {
        let mut v = 0u64;
        for shift in (0..64).step_by(7) {
            let (&b, rest) = self.0.split_first().context("the file is cut short")?;
            self.0 = rest;
            v |= u64::from(b & 127) << shift;
            if b < 128 {
                return Ok(v);
            }
        }
        bail!("it is not an .onnx file")
    }

    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        ensure!(n <= self.0.len(), "the file is cut short");
        let (part, rest) = self.0.split_at(n);
        self.0 = rest;
        Ok(part)
    }

    fn field(&mut self) -> Result<(u64, Value<'a>)> {
        let key = self.number()?;
        let value = match key & 7 {
            0 => Value::Number(self.number()?),
            1 => Value::Bytes(self.take(8)?),
            2 => {
                let n = self.number()?;
                Value::Bytes(self.take(usize::try_from(n)?)?)
            }
            5 => Value::Bytes(self.take(4)?),
            _ => bail!("it is not an .onnx file"),
        };
        Ok((key >> 3, value))
    }
}

impl<'a> Iterator for Fields<'a> {
    type Item = Result<(u64, Value<'a>)>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.0.is_empty() {
            return None;
        }
        let field = self.field();
        if field.is_err() {
            self.0 = &[];
        }
        Some(field)
    }
}

impl<'a> Value<'a> {
    fn bytes(self) -> Result<&'a [u8]> {
        match self {
            Self::Bytes(b) => Ok(b),
            Self::Number(_) => bail!("it is not an .onnx file"),
        }
    }

    fn text(self) -> Result<String> {
        Ok(std::str::from_utf8(self.bytes()?)?.to_string())
    }

    /// Uno o varios enteros: las listas pueden ir juntas o de uno en uno.
    fn ints(self) -> Result<Vec<i64>> {
        match self {
            Self::Number(v) => Ok(vec![v as i64]),
            Self::Bytes(b) => {
                let (mut rest, mut all) = (Fields(b), Vec::new());
                while !rest.0.is_empty() {
                    all.push(rest.number()? as i64);
                }
                Ok(all)
            }
        }
    }
}

fn read_tensor(bytes: &[u8]) -> Result<(String, Fixed)> {
    let (mut name, mut shape, mut kind, mut raw, mut floats, mut ints) = (String::new(), Vec::new(), 0, None, Vec::new(), Vec::new());
    for field in Fields(bytes) {
        match field? {
            (1, v) => shape.extend(v.ints()?),
            (2, Value::Number(v)) => kind = v,
            (4, v) => floats.extend(v.bytes()?.as_chunks().0.iter().map(|b| f32::from_le_bytes(*b))),
            (7, v) => ints.extend(v.ints()?),
            (8, v) => name = v.text()?,
            (9, v) => raw = Some(v.bytes()?),
            _ => {}
        }
    }
    let shape = shape.into_iter().map(usize::try_from).collect::<Result<Vec<_>, _>>()?;
    let count = shape.iter().try_fold(1usize, |n, &d| n.checked_mul(d)).context("a tensor is too large")?;
    let fixed = match kind {
        1 => {
            let data = raw.map_or(floats, |r| r.as_chunks().0.iter().map(|b| f32::from_le_bytes(*b)).collect());
            ensure!(data.len() == count, "{name} does not have the numbers it should");
            Fixed::Floats(Tensor { shape, data })
        }
        7 => Fixed::Ints(raw.map_or(ints, |r| r.as_chunks().0.iter().map(|b| i64::from_le_bytes(*b)).collect())),
        _ => bail!("{name} has numbers of a kind that is not supported"),
    };
    Ok((name, fixed))
}

/// Los atributos que son enteros; los demás no se miran.
fn read_attribute(bytes: &[u8]) -> Result<(String, Vec<i64>)> {
    let (mut name, mut all) = (String::new(), Vec::new());
    for field in Fields(bytes) {
        match field? {
            (1, v) => name = v.text()?,
            (3 | 8, v) => all.extend(v.ints()?),
            _ => {}
        }
    }
    Ok((name, all))
}

impl Attributes {
    fn list<const N: usize>(&self, name: &str, default: [i64; N]) -> Result<[usize; N]> {
        let list = match self.0.get(name) {
            Some(v) => <[i64; N]>::try_from(&v[..]).map_err(|_| anyhow!("{name} has {} numbers", v.len()))?,
            None => default,
        };
        ensure!(list.iter().all(|v| (0..1 << 16).contains(v)), "{name} is {list:?}");
        Ok(list.map(|v| v as usize))
    }

    fn one(&self, name: &str, default: i64) -> Result<usize> {
        Ok(self.list(name, [default])?[0])
    }
}

impl Net {
    pub fn open(path: &str) -> Result<Self> {
        std::fs::read(path).map_err(Into::into).and_then(|b| Self::parse(&b)).with_context(|| format!("could not read the model {path}"))
    }

    pub fn parse(bytes: &[u8]) -> Result<Self> {
        let mut graph = None;
        for field in Fields(bytes) {
            if let (7, v) = field? {
                graph = Some(v.bytes()?);
            }
        }
        let (mut fixed, mut names, mut nodes, mut inputs, mut outputs) = (Vec::new(), HashMap::new(), Vec::new(), Vec::new(), Vec::new());
        for field in Fields(graph.context("it is not an .onnx file")?) {
            let (which, value) = field?;
            match which {
                1 => nodes.push(value.bytes()?),
                5 => {
                    let (name, one) = read_tensor(value.bytes()?)?;
                    names.insert(name, From::Fixed(fixed.len()));
                    fixed.push(one);
                }
                11 | 12 => {
                    for field in Fields(value.bytes()?) {
                        if let (1, v) = field? {
                            if which == 11 { &mut inputs } else { &mut outputs }.push(v.text()?);
                        }
                    }
                }
                _ => {}
            }
        }
        // Los archivos antiguos cuentan también los pesos como entradas.
        inputs.retain(|i| !names.contains_key(i));
        ensure!(inputs.len() == 1, "the model takes {} inputs, not one", inputs.len());
        names.insert(inputs.remove(0), From::Made(0, false));
        let mut slots = 1;
        let mut layers = Vec::new();
        for node in nodes {
            let (mut layer, mut out) = (Layer { op: String::new(), inputs: Vec::new(), output: slots, with: Attributes::default() }, None);
            for field in Fields(node) {
                match field? {
                    (1, v) => {
                        let name = v.text()?;
                        layer.inputs.push(if name.is_empty() { From::Nothing } else { *names.get(&name).with_context(|| format!("nothing makes {name}"))? });
                    }
                    (2, v) => ensure!(out.replace(v.text()?).is_none(), "a layer has several outputs"),
                    (4, v) => layer.op = v.text()?,
                    (5, v) => {
                        let (name, value) = read_attribute(v.bytes()?)?;
                        layer.with.0.insert(name, value);
                    }
                    _ => {}
                }
            }
            names.insert(out.context("a layer has no output")?, From::Made(slots, false));
            slots += 1;
            layers.push(layer);
        }
        let given = outputs.iter().map(|o| match names.get(o) {
            Some(From::Made(slot, _)) => Ok(*slot),
            _ => bail!("nothing makes {o}"),
        });
        let given = given.collect::<Result<Vec<_>>>()?;
        // Quién usa cada cosa por última vez, y así la puede cambiar en el sitio.
        let mut used: Vec<bool> = (0..slots).map(|s| given.contains(&s)).collect();
        for layer in layers.iter_mut().rev() {
            for input in layer.inputs.iter_mut().rev() {
                if let From::Made(slot, last) = input {
                    *last = !std::mem::replace(&mut used[*slot], true);
                }
            }
        }
        Ok(Self { layers, fixed, slots, outputs, given })
    }

    /// Lo que da la red para `input`, en el orden de `outputs`.
    pub fn run(&self, input: Tensor) -> Result<Vec<Tensor>> {
        let mut made: Vec<Option<Tensor>> = vec![None; self.slots];
        made[0] = Some(input);
        for layer in &self.layers {
            let done = self.step(layer, &mut made).with_context(|| layer.op.clone()).map_err(|e| anyhow!("{e:#}"))?;
            for input in &layer.inputs {
                if let From::Made(slot, true) = input {
                    made[*slot].take().into_iter().for_each(|t| done_with(t.data));
                }
            }
            made[layer.output] = Some(done);
        }
        self.given.iter().map(|&slot| made[slot].clone().context("an output is missing")).collect()
    }

    fn step(&self, layer: &Layer, made: &mut [Option<Tensor>]) -> Result<Tensor> {
        let from = |i: usize| layer.inputs.get(i).copied().unwrap_or(From::Nothing);
        // Las que cambian cada número en su sitio.
        if let ("Relu" | "Sigmoid", From::Made(slot, last)) = (&layer.op[..], from(0)) {
            let mut x = if last { made[slot].take() } else { made[slot].clone() }.context("it has no input")?;
            match &layer.op[..] {
                "Relu" => x.data.iter_mut().for_each(|v| *v = v.max(0.0)),
                _ => sigmoid(&mut x.data),
            }
            return Ok(x);
        }
        let given = |i: usize| match from(i) {
            From::Fixed(k) => match &self.fixed[k] {
                Fixed::Floats(t) => Some(t),
                Fixed::Ints(_) => None,
            },
            From::Made(slot, _) => made[slot].as_ref(),
            From::Nothing => None,
        };
        let ints = |i: usize| match from(i) {
            From::Fixed(k) => match &self.fixed[k] {
                Fixed::Ints(v) => Ok(&v[..]),
                Fixed::Floats(_) => Err(anyhow!("its input {i} is not whole numbers")),
            },
            _ => Err(anyhow!("its input {i} is not in the file")),
        };
        let x = given(0).context("it has no input")?;
        let with = &layer.with;
        match &layer.op[..] {
            "Conv" => {
                let w = given(1).context("it has no weights")?;
                ensure!(with.list("dilations", [1, 1])? == [1, 1], "it skips points");
                let strides = with.list("strides", [1, 1])?;
                ensure!(strides[0] == strides[1] && strides[0] > 0, "its strides are {strides:?}");
                conv(x, w, given(2), strides[0], with.list("pads", [0; 4])?, with.one("group", 1)?)
            }
            "Mul" | "Add" => {
                let y = given(1).context("it has one input")?;
                ensure!(x.shape == y.shape, "its inputs are {:?} and {:?}", x.shape, y.shape);
                let pairs = x.data.iter().zip(&y.data);
                let data = if layer.op == "Mul" { pairs.map(|(a, b)| a * b).collect() } else { pairs.map(|(a, b)| a + b).collect() };
                Ok(Tensor { shape: x.shape.clone(), data })
            }
            "Concat" => {
                let all = (0..layer.inputs.len()).map(|i| given(i).context("an input is missing")).collect::<Result<Vec<_>>>()?;
                concat(&all, with.one("axis", 0)?)
            }
            "MaxPool" => pool(x, with.list("kernel_shape", [1, 1])?, with.list("strides", [1, 1])?, with.list("pads", [0; 4])?),
            "Resize" => {
                let by = given(2).context("it does not say how much")?;
                ensure!(by.data == [1.0, 1.0, 2.0, 2.0], "it is not twice as large, but {:?}", by.data);
                twice(x)
            }
            "Transpose" => transpose(x, with.0.get("perm").context("it has no order")?),
            "Reshape" => reshape(x, ints(1)?),
            "Slice" => slice(x, ints(1)?, ints(2)?, ints(3)?, ints(4)?),
            _ => bail!("this layer is not supported"),
        }
    }
}

// ---- Las capas. ----

thread_local! {
    /// Memoria que ya no hace falta: se vuelve a usar la última que se dejó, que aún está en la memoria rápida. Con varios núcleos a la vez, lo
    /// que manda es lo que se trae de la lenta.
    static SPARE: std::cell::RefCell<Vec<Vec<f32>>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// `n` números con lo que haya: hay que escribirlos todos.
fn space(n: usize) -> Vec<f32> {
    let mut v = SPARE.with_borrow_mut(|all| all.iter().rposition(|v| v.len() >= n && v.len() <= 2 * n).map(|i| all.remove(i))).unwrap_or_else(|| vec![0.0; n]);
    v.truncate(n);
    v
}

fn done_with(v: Vec<f32>) {
    SPARE.with_borrow_mut(|all| {
        if all.len() >= 8 {
            all.remove(0);
        }
        all.push(v);
    });
}

/// Suma a `sum` cada fila de `terms` por su número. Es donde se va casi todo el tiempo.
#[inline(always)]
fn blend(sum: &mut [f32], terms: &[(f32, &[f32])]) {
    let n = sum.len();
    let (fours, rest) = terms.as_chunks::<4>();
    for [(a, p), (b, q), (c, r), (d, s)] in fours {
        let (p, q, r, s) = (&p[..n], &q[..n], &r[..n], &s[..n]);
        for i in 0..n {
            sum[i] += a * p[i] + b * q[i] + c * r[i] + d * s[i];
        }
    }
    for (a, p) in rest {
        sum.iter_mut().zip(&p[..n]).for_each(|(v, x)| *v += a * x);
    }
}

/// Hace `$work` de ocho en ocho números si esta máquina puede. No junta la multiplicación con la suma, y así sale igual en todas.
macro_rules! wide {
    ($name:ident, $work:ident, $($arg:ident: $type:ty),+) => {
        fn $name($($arg: $type),+) {
            #[cfg(target_arch = "x86_64")]
            if is_x86_feature_detected!("avx2") {
                #[target_feature(enable = "avx2")]
                fn eight($($arg: $type),+) {
                    $work($($arg),+)
                }
                // SAFETY: se acaba de comprobar que esta máquina lo tiene.
                return unsafe { eight($($arg),+) };
            }
            $work($($arg),+)
        }
    };
}
wide!(mix, blend, sum: &mut [f32], terms: &[(f32, &[f32])]);
wide!(cross, crossed, out: &mut [f32], size: usize, from: usize, packed: &[f32], weights: &[f32], bias: &[f32], each: usize);

/// Los puntos que `cross` hace a la vez.
const SIDE: usize = 16;

/// Deja en cada canal de `out` (de `size` puntos), en los `SIDE` puntos que hay desde `from`, su `bias` más los `each` de la entrada por sus pesos. `packed`:
/// esos puntos de la entrada, un canal tras otro: así todo está junto en la memoria, y lo que se va sumando no sale de los registros.
#[inline(always)]
fn crossed(out: &mut [f32], size: usize, from: usize, packed: &[f32], weights: &[f32], bias: &[f32], each: usize) {
    const AT_ONCE: usize = 4;
    let (inputs, _) = packed.as_chunks::<SIDE>();
    for (four, weights) in weights.chunks(AT_ONCE * each).enumerate() {
        let mut sums = [[0.0f32; SIDE]; AT_ONCE];
        let many = weights.len() / each;
        if many == AT_ONCE {
            let (a, rest) = weights.split_at(each);
            let (b, rest) = rest.split_at(each);
            let (c, d) = rest.split_at(each);
            for ((((x, a), b), c), d) in inputs.iter().zip(a).zip(b).zip(c).zip(d) {
                for p in 0..SIDE {
                    sums[0][p] += a * x[p];
                    sums[1][p] += b * x[p];
                    sums[2][p] += c * x[p];
                    sums[3][p] += d * x[p];
                }
            }
        } else {
            for (sum, weights) in sums.iter_mut().zip(weights.chunks_exact(each)) {
                for (x, a) in inputs.iter().zip(weights) {
                    (0..SIDE).for_each(|p| sum[p] += a * x[p]);
                }
            }
        }
        for (o, sum) in sums.iter().take(many).enumerate() {
            let channel = four * AT_ONCE + o;
            let start = channel * size + from;
            let end = (start + SIDE).min((channel + 1) * size);
            let more = bias.get(channel).copied().unwrap_or(0.0);
            out[start..end].iter_mut().zip(sum).for_each(|(v, s)| *v = s + more);
        }
    }
}
wide!(sigmoid, soft, all: &mut [f32]);

/// 1 / (1 + e⁻ˣ), con e⁻ˣ como 2ⁿ por un polinomio, para que el compilador lo haga de varios en varios.
#[inline(always)]
fn soft(all: &mut [f32]) {
    const ROUND: f32 = 12_582_912.0; // al sumarlo no quedan decimales
    for v in all {
        let t = -v.clamp(-87.0, 87.0) * std::f32::consts::LOG2_E;
        let whole = t + ROUND;
        let part = (t - (whole - ROUND)) * std::f32::consts::LN_2;
        let power = 1.0 + part * (1.0 + part * (0.5 + part * (1.0 / 6.0 + part * (1.0 / 24.0 + part * (1.0 / 120.0 + part / 720.0)))));
        let scale = f32::from_bits((whole.to_bits().wrapping_sub(ROUND.to_bits()).wrapping_add(127)) << 23);
        *v = 1.0 / (1.0 + power * scale);
    }
}

fn sides(x: &Tensor) -> Result<[usize; 3]> {
    match x.shape[..] {
        [1, c, h, w] => Ok([c, h, w]),
        _ => bail!("its input is {:?}, not one picture", x.shape),
    }
}

/// Cuántas veces cabe `kernel` en `size`, con sus bordes.
fn fits(size: usize, before: usize, after: usize, kernel: usize, stride: usize) -> Result<usize> {
    let all = size + before + after;
    ensure!(kernel > 0 && kernel <= all, "it is larger than the picture");
    Ok((all - kernel) / stride + 1)
}

fn conv(x: &Tensor, weights: &Tensor, bias: Option<&Tensor>, stride: usize, pads: [usize; 4], groups: usize) -> Result<Tensor> {
    /// Los puntos que se hacen de una vez, para que quepan en la memoria rápida.
    const BLOCK: usize = 256;
    let [c, h, w] = sides(x)?;
    let [n, each, kh, kw] = weights.shape[..] else { bail!("its weights are {:?}", weights.shape) };
    ensure!(groups > 0 && c == each * groups && n % groups == 0, "it has weights for {} channels, not {c}", each * groups);
    ensure!(bias.is_none_or(|b| b.data.len() == n), "its bias is wrong");
    let (to_h, to_w) = (fits(h, pads[0], pads[2], kh, stride)?, fits(w, pads[1], pads[3], kw, stride)?);
    let mut out = space(n * to_h * to_w);
    let bias = bias.map_or(&[][..], |b| &b.data);
    let base = |o: usize| bias.get(o).copied().unwrap_or(0.0);
    let per = n / groups;
    let kernel = |o: usize| &weights.data[o * each * kh * kw..][..each * kh * kw];
    let mut terms = Vec::with_capacity(each * kh * kw);

    if (kh, kw, stride, pads) == (1, 1, 1, [0; 4]) {
        let size = h * w;
        if groups == 1 {
            let mut packed = vec![0.0; each * SIDE];
            for from in (0..size).step_by(SIDE) {
                let points = SIDE.min(size - from);
                for (i, to) in packed.chunks_exact_mut(SIDE).enumerate() {
                    to[..points].copy_from_slice(&x.data[i * size + from..][..points]);
                }
                cross(&mut out, size, from, &packed, &weights.data, bias, each);
            }
            return Ok(Tensor { shape: vec![1, n, to_h, to_w], data: out });
        }
        for from in (0..size).step_by(BLOCK) {
            let to = (from + BLOCK).min(size);
            for o in 0..n {
                let first = o / per * each;
                terms.clear();
                terms.extend(kernel(o).iter().enumerate().map(|(i, &k)| (k, &x.data[(first + i) * size..][from..to])));
                out[o * size..][from..to].fill(base(o));
                mix(&mut out[o * size..][from..to], &terms);
            }
        }
        return Ok(Tensor { shape: vec![1, n, to_h, to_w], data: out });
    }

    if (each, per, stride) == (1, 1, 1) {
        // Cada canal con lo suyo: de uno en uno caben en la memoria rápida, con sus bordes de ceros.
        let (tall, wide) = (h + pads[0] + pads[2], w + pads[1] + pads[3]);
        let mut ready = vec![0.0; tall * wide];
        for (o, plane) in out.chunks_exact_mut(to_h * to_w).enumerate() {
            for (to, from) in ready.chunks_exact_mut(wide).skip(pads[0]).zip(x.data[o * h * w..][..h * w].chunks_exact(w)) {
                to[pads[1]..][..w].copy_from_slice(from);
            }
            let mut terms = Vec::with_capacity(kh * kw);
            for (y, row) in plane.chunks_exact_mut(to_w).enumerate() {
                terms.clear();
                terms.extend(kernel(o).iter().enumerate().map(|(i, &k)| (k, &ready[(y + i / kw) * wide + i % kw..][..to_w])));
                row.fill(base(o));
                mix(row, &terms);
            }
        }
        return Ok(Tensor { shape: vec![1, n, to_h, to_w], data: out });
    }

    // Cada canal con sus bordes de ceros y, si se salta puntos, con cada columna del núcleo aparte.
    let (tall, wide) = (h + pads[0] + pads[2], w + pads[1] + pads[3]);
    let columns = if stride == 1 { 1 } else { kw };
    let row = if stride == 1 { wide } else { to_w };
    let mut ready = vec![0.0; c * tall * columns * row];
    let mut line = vec![0.0; wide];
    for (k, plane) in ready.chunks_exact_mut(tall * columns * row).enumerate() {
        for y in 0..h {
            let from = &x.data[(k * h + y) * w..][..w];
            let to = &mut plane[(y + pads[0]) * columns * row..][..columns * row];
            if stride == 1 {
                to[pads[1]..][..w].copy_from_slice(from);
                continue;
            }
            line[pads[1]..][..w].copy_from_slice(from);
            for (j, to) in to.chunks_exact_mut(row).enumerate() {
                to.iter_mut().zip(line[j..].iter().step_by(stride)).for_each(|(a, b)| *a = *b);
            }
        }
    }
    for y in 0..to_h {
        for o in 0..n {
            let first = o / per * each;
            terms.clear();
            for (i, &k) in kernel(o).iter().enumerate() {
                let (channel, r, j) = (first + i / (kh * kw), i / kw % kh, i % kw);
                let start = ((channel * tall + y * stride + r) * columns + if stride == 1 { 0 } else { j }) * row;
                terms.push((k, &ready[start + if stride == 1 { j } else { 0 }..][..to_w]));
            }
            let row = &mut out[(o * to_h + y) * to_w..][..to_w];
            row.fill(base(o));
            mix(row, &terms);
        }
    }
    Ok(Tensor { shape: vec![1, n, to_h, to_w], data: out })
}

/// El mayor de cada ventana: primero de cada columna y luego de cada fila.
fn pool(x: &Tensor, [kh, kw]: [usize; 2], [sh, sw]: [usize; 2], pads: [usize; 4]) -> Result<Tensor> {
    let [c, h, w] = sides(x)?;
    ensure!(sh > 0 && sw > 0, "it does not move");
    let (to_h, to_w) = (fits(h, pads[0], pads[2], kh, sh)?, fits(w, pads[1], pads[3], kw, sw)?);
    let mut data = Vec::with_capacity(c * to_h * to_w);
    let mut tops = vec![0.0f32; w];
    // Lo que tapa la ventana número `i` sin contar los bordes.
    let span = |i: usize, stride: usize, before: usize, kernel: usize, size: usize| (i * stride).saturating_sub(before).min(size)..(i * stride + kernel).saturating_sub(before).min(size);
    for plane in x.data.chunks_exact((h * w).max(1)) {
        for y in 0..to_h {
            tops.fill(f32::MIN);
            for r in span(y, sh, pads[0], kh, h) {
                tops.iter_mut().zip(&plane[r * w..][..w]).for_each(|(a, &b)| *a = a.max(b));
            }
            data.extend((0..to_w).map(|i| tops[span(i, sw, pads[1], kw, w)].iter().fold(f32::MIN, |a, &b| a.max(b))));
        }
    }
    Ok(Tensor { shape: vec![1, c, to_h, to_w], data })
}

fn twice(x: &Tensor) -> Result<Tensor> {
    let [c, h, w] = sides(x)?;
    let mut data = Vec::with_capacity(4 * x.data.len());
    for row in x.data.chunks_exact(w.max(1)) {
        let from = data.len();
        data.extend(row.iter().flat_map(|&v| [v, v]));
        data.extend_from_within(from..);
    }
    Ok(Tensor { shape: vec![1, c, 2 * h, 2 * w], data })
}

fn concat(all: &[&Tensor], axis: usize) -> Result<Tensor> {
    let first = &all.first().context("it has no input")?.shape;
    ensure!(axis < first.len(), "it has no axis {axis}");
    let same = |t: &Tensor| t.shape.len() == first.len() && t.shape.iter().zip(first).enumerate().all(|(i, (a, b))| i == axis || a == b);
    ensure!(all.iter().all(|t| same(t)), "its inputs do not fit together");
    let mut shape = first.clone();
    shape[axis] = all.iter().map(|t| t.shape[axis]).sum();
    let after: usize = first[axis + 1..].iter().product();
    let mut data = Vec::with_capacity(shape.iter().product());
    for i in 0..first[..axis].iter().product() {
        for t in all {
            let n = t.shape[axis] * after;
            data.extend_from_slice(&t.data[i * n..][..n]);
        }
    }
    Ok(Tensor { shape, data })
}

/// Lo que hay que avanzar en los datos para pasar al siguiente de cada eje.
fn steps(shape: &[usize]) -> Vec<usize> {
    (0..shape.len()).map(|i| shape[i + 1..].iter().product()).collect()
}

/// Los números que hay en `start` más un múltiplo de cada paso, en orden: `shape` dice cuántos de cada eje.
fn gather(from: &[f32], start: usize, shape: &[usize], steps: &[usize]) -> Vec<f32> {
    let mut all = vec![start];
    for (&n, &step) in shape.iter().zip(steps) {
        all = all.iter().flat_map(|&at| (0..n).map(move |i| at + i * step)).collect();
    }
    all.into_iter().map(|at| from[at]).collect()
}

fn transpose(x: &Tensor, order: &[i64]) -> Result<Tensor> {
    let mut sorted = order.to_vec();
    sorted.sort_unstable();
    ensure!(sorted.iter().copied().eq(0..x.shape.len() as i64), "its order is {order:?}");
    let own = steps(&x.shape);
    let (shape, steps): (Vec<_>, Vec<_>) = order.iter().map(|&i| (x.shape[i as usize], own[i as usize])).unzip();
    Ok(Tensor { data: gather(&x.data, 0, &shape, &steps), shape })
}

fn reshape(x: &Tensor, to: &[i64]) -> Result<Tensor> {
    let known = to.iter().enumerate().map(|(i, &d)| match d {
        -1 => Ok(None),
        0 => x.shape.get(i).map(|&d| Some(d)).with_context(|| format!("it has no axis {i}")),
        _ => Ok(Some(usize::try_from(d)?)),
    });
    let known = known.collect::<Result<Vec<_>>>()?;
    let count = known.iter().flatten().try_fold(1usize, |n, &d| n.checked_mul(d)).context("it is too large")?;
    let shape: Vec<_> = known.iter().map(|d| d.unwrap_or(x.data.len() / count.max(1))).collect();
    ensure!(known.iter().filter(|d| d.is_none()).count() < 2 && shape.iter().product::<usize>() == x.data.len(), "{:?} does not fit in {to:?}", x.shape);
    Ok(Tensor { shape, data: x.data.clone() })
}

fn slice(x: &Tensor, starts: &[i64], ends: &[i64], axes: &[i64], by: &[i64]) -> Result<Tensor> {
    let mut steps = steps(&x.shape);
    let mut shape = x.shape.clone();
    let mut first = 0;
    ensure!([ends.len(), axes.len(), by.len()] == [starts.len(); 3], "its inputs do not fit together");
    for (((&start, &end), &axis), &by) in starts.iter().zip(ends).zip(axes).zip(by) {
        let axis = usize::try_from(axis).ok().filter(|&a| a < x.shape.len()).with_context(|| format!("it has no axis {axis}"))?;
        ensure!(by > 0 && start >= 0 && end >= 0, "it goes backwards");
        let size = x.shape[axis] as i64;
        let (start, end) = (start.min(size), end.min(size));
        shape[axis] = ((end - start).max(0) as usize).div_ceil(by as usize);
        first += start as usize * steps[axis];
        steps[axis] *= by as usize;
    }
    Ok(Tensor { data: gather(&x.data, first, &shape, &steps), shape })
}

/// Escribe archivos .onnx para las pruebas.
#[cfg(test)]
pub mod bake {
    fn number(out: &mut Vec<u8>, mut v: u64) {
        while v > 127 {
            out.push(v as u8 | 128);
            v >>= 7;
        }
        out.push(v as u8);
    }

    fn whole(field: u64, v: i64) -> Vec<u8> {
        let mut out = Vec::new();
        number(&mut out, field << 3);
        number(&mut out, v as u64);
        out
    }

    fn part(field: u64, bytes: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        number(&mut out, field << 3 | 2);
        number(&mut out, bytes.len() as u64);
        out.extend(bytes);
        out
    }

    fn tensor(name: &str, shape: &[usize], kind: i64, raw: Vec<u8>) -> Vec<u8> {
        let dims = shape.iter().flat_map(|&d| whole(1, d as i64));
        let all: Vec<u8> = dims.chain(whole(2, kind)).chain(part(8, name.as_bytes())).chain(part(9, &raw)).collect();
        part(5, &all)
    }

    pub fn floats(name: &str, shape: &[usize], v: &[f32]) -> Vec<u8> {
        tensor(name, shape, 1, v.iter().flat_map(|v| v.to_le_bytes()).collect())
    }

    pub fn ints(name: &str, v: &[i64]) -> Vec<u8> {
        tensor(name, &[v.len()], 7, v.iter().flat_map(|v| v.to_le_bytes()).collect())
    }

    /// Una capa. Los atributos de un solo número van como tales, y los demás, como listas.
    pub fn node(op: &str, inputs: &[&str], output: &str, attributes: &[(&str, &[i64])]) -> Vec<u8> {
        let mut all: Vec<u8> = inputs.iter().flat_map(|i| part(1, i.as_bytes())).chain(part(2, output.as_bytes())).chain(part(4, op.as_bytes())).collect();
        for (name, v) in attributes {
            let one = ["group", "axis"].contains(name);
            let value = if one { [whole(3, v[0]), whole(20, 2)].concat() } else { [v.iter().flat_map(|&v| whole(8, v)).collect(), whole(20, 7)].concat() };
            all.extend(part(5, &[part(1, name.as_bytes()), value].concat()));
        }
        part(1, &all)
    }

    /// Un archivo entero, que recibe `x`.
    pub fn model(parts: &[Vec<u8>], outputs: &[&str]) -> Vec<u8> {
        let mut graph = parts.concat();
        graph.extend(part(11, &part(1, b"x")));
        outputs.iter().for_each(|o| graph.extend(part(12, &part(1, o.as_bytes()))));
        part(7, &graph)
    }
}

#[cfg(test)]
mod tests {
    use super::bake::{floats, ints, model, node};
    use super::*;

    /// Números entre -1 y 1 que parecen al azar.
    fn noise(n: usize, seed: u32) -> Vec<f32> {
        (0..n as u32).map(|i| (((i + 1).wrapping_mul(0x9E37_79B1) ^ seed.wrapping_mul(0x85EB_CA77)).wrapping_mul(0x2C1B_3C6D) >> 8) as f32 / 8_388_608.0 - 1.0).collect()
    }

    fn tensor(shape: &[usize], data: Vec<f32>) -> Tensor {
        Tensor { shape: shape.to_vec(), data }
    }

    fn run(parts: &[Vec<u8>], x: &Tensor) -> Tensor {
        Net::parse(&model(parts, &["y"])).unwrap().run(x.clone()).unwrap().remove(0)
    }

    fn close(a: &Tensor, b: &Tensor) {
        assert_eq!(a.shape, b.shape);
        for (i, (a, b)) in a.data.iter().zip(&b.data).enumerate() {
            assert!((a - b).abs() < 1e-4 * b.abs().max(1.0), "el {i}: {a} y no {b}");
        }
    }

    /// Una convolución como la cuenta la definición.
    fn slow(x: &Tensor, w: &Tensor, bias: &[f32], stride: usize, pads: [usize; 4], groups: usize) -> Tensor {
        let [_, c, h, wide] = x.shape[..] else { panic!() };
        let [o, each, k, l] = w.shape[..] else { panic!() };
        let (to_h, to_w) = ((h + pads[0] + pads[2] - k) / stride + 1, (wide + pads[1] + pads[3] - l) / stride + 1);
        let mut out = Vec::new();
        for n in 0..o {
            let first = n * groups / o * (c / groups);
            for (y, z) in (0..to_h).flat_map(|y| (0..to_w).map(move |z| (y, z))) {
                let mut sum = bias[n];
                for (m, i, j) in (0..each).flat_map(|m| (0..k).flat_map(move |i| (0..l).map(move |j| (m, i, j)))) {
                    let (u, v) = ((y * stride + i).wrapping_sub(pads[0]), (z * stride + j).wrapping_sub(pads[1]));
                    if u < h && v < wide {
                        sum += w.data[((n * each + m) * k + i) * l + j] * x.data[((first + m) * h + u) * wide + v];
                    }
                }
                out.push(sum);
            }
        }
        tensor(&[1, o, to_h, to_w], out)
    }

    #[test]
    fn las_convoluciones_salen_como_en_la_definicion() {
        for (c, o, k, stride, pads, groups) in [
            (3, 16, 3, 2, [1, 1, 1, 1], 1), // la primera de YuNet
            (16, 7, 1, 1, [0; 4], 1),
            (5, 9, 1, 1, [0; 4], 1),
            (6, 5, 3, 1, [1, 1, 1, 1], 1),
            (7, 7, 3, 1, [1, 1, 1, 1], 7), // cada canal, con lo suyo
            (6, 6, 3, 2, [1, 1, 1, 1], 6),
            (4, 4, 5, 1, [2, 2, 2, 2], 4),
            (2, 3, 3, 2, [0, 0, 1, 1], 1), // con más borde por un lado
        ] {
            for (h, w) in [(12, 20), (7, 9), (16, 40)] {
                let x = tensor(&[1, c, h, w], noise(c * h * w, 1));
                let weights = tensor(&[o, c / groups, k, k], noise(o * c / groups * k * k, 2));
                let bias = noise(o, 3);
                let [s, p] = [[stride as i64; 2].to_vec(), pads.map(|p| p as i64).to_vec()];
                let layer = node("Conv", &["x", "w", "b"], "y", &[("strides", &s), ("pads", &p), ("group", &[groups as i64])]);
                let done = run(&[layer, floats("w", &weights.shape, &weights.data), floats("b", &[o], &bias)], &x);
                close(&done, &slow(&x, &weights, &bias, stride, pads, groups));
            }
        }
        // Sin término fijo y sin decir ni el paso ni los bordes.
        let (x, w) = (tensor(&[1, 2, 5, 5], noise(50, 4)), tensor(&[3, 2, 1, 1], noise(6, 5)));
        close(&run(&[node("Conv", &["x", "w"], "y", &[]), floats("w", &w.shape, &w.data)], &x), &slow(&x, &w, &[0.0; 3], 1, [0; 4], 1));
    }

    #[test]
    fn las_demas_capas() {
        let x = tensor(&[1, 2, 4, 6], noise(48, 6).iter().map(|v| v * 12.0).collect());
        let each = |f: fn(f32) -> f32| Tensor { data: x.data.iter().map(|&v| f(v)).collect(), ..x.clone() };
        close(&run(&[node("Relu", &["x"], "y", &[])], &x), &each(|v| v.max(0.0)));
        close(&run(&[node("Sigmoid", &["x"], "y", &[])], &x), &each(|v| 1.0 / (1.0 + (-v).exp())));
        close(&run(&[node("Sigmoid", &["x"], "s", &[]), node("Mul", &["x", "s"], "y", &[])], &x), &each(|v| v / (1.0 + (-v).exp())));
        close(&run(&[node("Add", &["x", "x"], "y", &[])], &x), &each(|v| 2.0 * v));
        let far = tensor(&[1, 1, 1, 4], vec![-1000.0, -90.0, 90.0, 1000.0]);
        close(&run(&[node("Sigmoid", &["x"], "y", &[])], &far), &tensor(&[1, 1, 1, 4], vec![0.0, 0.0, 1.0, 1.0]));

        // El mayor de cada cuadro; con borde, lo de fuera no cuenta.
        let at = |c: usize, i: usize, j: usize| x.data[(c * 4 + i) * 6 + j];
        let halves = (0..2).flat_map(|c| (0..6).map(move |p| (c, p / 3 * 2, p % 3 * 2))).map(|(c, i, j)| at(c, i, j).max(at(c, i + 1, j)).max(at(c, i, j + 1)).max(at(c, i + 1, j + 1)));
        close(&run(&[node("MaxPool", &["x"], "y", &[("kernel_shape", &[2, 2]), ("strides", &[2, 2])])], &x), &tensor(&[1, 2, 2, 3], halves.collect()));
        let around = (0..48usize).map(|p| (p / 24, p % 24 / 6, p % 6)).map(|(c, i, j)| (i.saturating_sub(1)..(i + 2).min(4)).flat_map(|u| (j.saturating_sub(1)..(j + 2).min(6)).map(move |v| (u, v))).map(|(u, v)| at(c, u, v)).fold(f32::MIN, f32::max));
        close(&run(&[node("MaxPool", &["x"], "y", &[("kernel_shape", &[3, 3]), ("pads", &[1, 1, 1, 1])])], &x), &tensor(&[1, 2, 4, 6], around.collect()));

        let twice = (0..192).map(|p| at(p / 96, p % 96 / 12 / 2, p % 12 / 2));
        close(&run(&[node("Resize", &["x", "", "by"], "y", &[]), floats("by", &[4], &[1.0, 1.0, 2.0, 2.0])], &x), &tensor(&[1, 2, 8, 12], twice.collect()));
        let last = (0..48).map(|p| at(p % 2, p / 12, p % 12 / 2));
        close(&run(&[node("Transpose", &["x"], "y", &[("perm", &[0, 2, 3, 1])])], &x), &tensor(&[1, 4, 6, 2], last.collect()));
        close(&run(&[node("Reshape", &["x", "to"], "y", &[]), ints("to", &[0, 2, -1])], &x), &tensor(&[1, 2, 24], x.data.clone()));
    }

    #[test]
    fn juntar_y_partir() {
        let x = tensor(&[1, 2, 4, 6], noise(48, 7));
        let at = |c: usize, i: usize, j: usize| x.data[(c * 4 + i) * 6 + j];
        close(&run(&[node("Concat", &["x", "x"], "y", &[("axis", &[1])])], &x), &tensor(&[1, 4, 4, 6], [x.data.clone(), x.data.clone()].concat()));
        let rows = (0..96).map(|p| at(p / 48, p % 48 / 6 % 4, p % 6));
        close(&run(&[node("Concat", &["x", "x"], "y", &[("axis", &[2])])], &x), &tensor(&[1, 2, 8, 6], rows.collect()));
        // Una de cada dos filas, empezando por la segunda, hasta el final.
        let cut = [ints("a", &[1]), ints("b", &[i64::MAX]), ints("c", &[2]), ints("d", &[2])];
        let odd = (0..24).map(|p| at(p / 12, p % 12 / 6 * 2 + 1, p % 6));
        close(&run(&[vec![node("Slice", &["x", "a", "b", "c", "d"], "y", &[])], cut.to_vec()].concat(), &x), &tensor(&[1, 2, 2, 6], odd.collect()));
    }

    #[test]
    fn da_las_salidas_por_su_nombre_y_se_puede_repetir() {
        let net = Net::parse(&model(&[node("Relu", &["x"], "a", &[]), node("Add", &["a", "x"], "b", &[])], &["b", "a"])).unwrap();
        assert_eq!(net.outputs, ["b", "a"]);
        let x = tensor(&[1, 1, 1, 2], vec![-1.0, 3.0]);
        for _ in 0..2 {
            let out = net.run(x.clone()).unwrap();
            assert_eq!([&out[0].data, &out[1].data], [&vec![-1.0, 6.0], &vec![0.0, 3.0]]);
        }
    }

    #[test]
    fn un_archivo_que_no_vale_da_un_error() {
        let good = model(&[node("Conv", &["x", "w"], "y", &[]), floats("w", &[1, 1, 1, 1], &[1.0])], &["y"]);
        assert!(Net::parse(&good).is_ok());
        for n in 0..good.len() {
            let _ = Net::parse(&good[..n]).and_then(|net| net.run(tensor(&[1, 1, 2, 2], vec![0.0; 4]))); // cortado: con error o sin él, pero sin caerse
        }
        assert!(Net::parse(b"not a model").is_err());
        let error = |parts: &[Vec<u8>], x: Tensor| Net::parse(&model(parts, &["y"])).and_then(|n| n.run(x)).map(|_| ()).unwrap_err().to_string();
        let x = || tensor(&[1, 1, 2, 2], vec![0.0; 4]);
        assert!(error(&[node("Gemm", &["x"], "y", &[])], x()).contains("Gemm"));
        assert!(error(&[node("Relu", &["z"], "y", &[])], x()).contains('z'));
        assert!(error(&[node("Conv", &["x", "w"], "y", &[]), floats("w", &[1, 3, 1, 1], &[1.0; 3])], x()).contains("Conv"), "otros canales");
        assert!(error(&[node("Conv", &["x", "w"], "y", &[]), floats("w", &[1, 1, 3, 3], &[1.0; 9])], x()).contains("Conv"), "más grande que la imagen");
        assert!(error(&[node("Reshape", &["x", "to"], "y", &[]), ints("to", &[3, -1])], x()).contains("Reshape"));
        assert!(error(&[node("Mul", &["x", "w"], "y", &[]), floats("w", &[3], &[1.0; 3])], x()).contains("Mul"));
    }
}
