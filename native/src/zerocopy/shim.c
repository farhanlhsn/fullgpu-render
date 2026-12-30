// Puente C entre libav* (NVDEC, scale_cuda, NVENC) y la memoria que comparte Vulkan con CUDA.
// Está en C porque las estructuras de libav cambian entre versiones: aquí las resuelven las cabeceras instaladas.
// CUDA se abre con dlopen (viene con el driver), así que no hace falta el SDK para compilar.

#include <dlfcn.h>
#include <math.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#define CUDA_VERSION 12000 // evita que hwcontext_cuda.h busque <cuda.h>
typedef int CUresult;
typedef int CUdevice;
typedef unsigned long long CUdeviceptr;
typedef struct CUctx_st *CUcontext;
typedef struct CUstream_st *CUstream;
typedef struct CUarray_st *CUarray;
typedef struct CUextMemory_st *CUexternalMemory;
typedef struct {
    size_t Width, Height, Depth;
    int Format;
    unsigned int NumChannels, Flags;
} CUDA_ARRAY3D_DESCRIPTOR;

#include <libavcodec/avcodec.h>
#include <libavfilter/avfilter.h>
#include <libavfilter/buffersink.h>
#include <libavfilter/buffersrc.h>
#include <libavformat/avformat.h>
#include <libavutil/hwcontext.h>
#include <libavutil/hwcontext_cuda.h>
#include <libavutil/imgutils.h>
#include <libavutil/mastering_display_metadata.h>
#include <libavutil/opt.h>
#include <libavutil/pixdesc.h>

typedef struct {
    size_t srcXInBytes, srcY;
    int srcMemoryType;
    const void *srcHost;
    CUdeviceptr srcDevice;
    CUarray srcArray;
    size_t srcPitch;
    size_t dstXInBytes, dstY;
    int dstMemoryType;
    void *dstHost;
    CUdeviceptr dstDevice;
    CUarray dstArray;
    size_t dstPitch;
    size_t WidthInBytes, Height;
} Memcpy2D;
enum { MEM_HOST = 1, MEM_DEVICE = 2 };

typedef struct {
    int type; // 1 = OPAQUE_FD
    union {
        int fd;
        struct {
            void *handle;
            const void *name;
        } win32;
    } handle;
    unsigned long long size;
    unsigned int flags; // 1 = asignación dedicada
    unsigned int reserved[16];
} ExtMemHandle;

typedef struct {
    unsigned long long offset, size;
    unsigned int flags;
    unsigned int reserved[16];
} ExtMemBuffer;

static struct {
    void *lib;
    CUresult (*Init)(unsigned);
    CUresult (*DeviceGetCount)(int *);
    CUresult (*DeviceGet)(CUdevice *, int);
    CUresult (*DeviceGetUuid)(char *, CUdevice);
    CUresult (*CtxPushCurrent)(CUcontext);
    CUresult (*CtxPopCurrent)(CUcontext *);
    CUresult (*StreamCreate)(CUstream *, unsigned);
    CUresult (*StreamSynchronize)(CUstream);
    CUresult (*StreamDestroy)(CUstream);
    CUresult (*Memcpy2DAsync)(const Memcpy2D *, CUstream);
    CUresult (*MemFree)(CUdeviceptr);
    CUresult (*ImportExternalMemory)(CUexternalMemory *, const ExtMemHandle *);
    CUresult (*ExternalMemoryGetMappedBuffer)(CUdeviceptr *, CUexternalMemory, const ExtMemBuffer *);
    CUresult (*DestroyExternalMemory)(CUexternalMemory);
    CUresult (*GetErrorName)(CUresult, const char **);
} cu;

typedef struct {
    char *buf;
    int len;
} Err;

static int fail(Err e, int code, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(e.buf, e.len, fmt, ap);
    va_end(ap);
    if (code < 0 && n >= 0 && n < e.len - 3) {
        n += snprintf(e.buf + n, e.len - n, ": ");
        av_strerror(code, e.buf + n, e.len - n);
    }
    return -1;
}

static int cu_fail(Err e, const char *what, CUresult r) {
    const char *name = "?";
    cu.GetErrorName(r, &name);
    return fail(e, 0, "%s: %s", what, name);
}

static int load_cuda(Err e) {
    if (cu.lib) return 0;
    void *lib = dlopen("libcuda.so.1", RTLD_NOW);
    if (!lib) return fail(e, 0, "no libcuda.so.1");
#define SYM(field, name) \
    if (!(*(void **)&cu.field = dlsym(lib, name))) return fail(e, 0, "libcuda has no %s", name)
    SYM(Init, "cuInit");
    SYM(DeviceGetCount, "cuDeviceGetCount");
    SYM(DeviceGet, "cuDeviceGet");
    SYM(DeviceGetUuid, "cuDeviceGetUuid");
    SYM(CtxPushCurrent, "cuCtxPushCurrent_v2");
    SYM(CtxPopCurrent, "cuCtxPopCurrent_v2");
    SYM(StreamCreate, "cuStreamCreate");
    SYM(StreamSynchronize, "cuStreamSynchronize");
    SYM(StreamDestroy, "cuStreamDestroy_v2");
    SYM(Memcpy2DAsync, "cuMemcpy2DAsync_v2");
    SYM(MemFree, "cuMemFree_v2");
    SYM(ImportExternalMemory, "cuImportExternalMemory");
    SYM(ExternalMemoryGetMappedBuffer, "cuExternalMemoryGetMappedBuffer");
    SYM(DestroyExternalMemory, "cuDestroyExternalMemory");
    SYM(GetErrorName, "cuGetErrorName");
#undef SYM
    cu.lib = lib;
    return 0;
}

static CUcontext ctx_of(AVBufferRef *hw) {
    return ((AVCUDADeviceContext *)((AVHWDeviceContext *)hw->data)->hwctx)->cuda_ctx;
}

// ---------------------------------------------------------------- dispositivo y memoria compartida

/// Abre CUDA en la misma GPU física que usa Vulkan (se emparejan por UUID, no por orden).
AVBufferRef *fg_device_open(const uint8_t uuid[16], char *err, int errlen) {
    Err e = {err, errlen};
    if (load_cuda(e) < 0) return NULL;
    CUresult r = cu.Init(0);
    if (r) return cu_fail(e, "cuInit", r), NULL;
    int count = 0;
    cu.DeviceGetCount(&count);
    for (int i = 0; i < count; i++) {
        CUdevice dev;
        char id[16];
        if (cu.DeviceGet(&dev, i) || cu.DeviceGetUuid(id, dev) || memcmp(id, uuid, 16)) continue;
        char name[16];
        snprintf(name, sizeof name, "%d", i);
        AVBufferRef *hw = NULL;
        int ret = av_hwdevice_ctx_create(&hw, AV_HWDEVICE_TYPE_CUDA, name, NULL, 0);
        if (ret < 0) return fail(e, ret, "CUDA device %d", i), NULL;
        return hw;
    }
    fail(e, 0, "the Vulkan GPU is not a CUDA device");
    return NULL;
}

void fg_device_close(AVBufferRef *hw) { av_buffer_unref(&hw); }

/// Contexto de libav sobre el mismo CUcontext pero con su propio stream: así cada hilo solo espera lo suyo.
static AVBufferRef *with_stream(AVBufferRef *base, CUstream *stream, Err e) {
    CUcontext ctx = ctx_of(base), old;
    cu.CtxPushCurrent(ctx);
    CUresult r = cu.StreamCreate(stream, 0);
    cu.CtxPopCurrent(&old);
    if (r) return cu_fail(e, "cuStreamCreate", r), NULL;
    AVBufferRef *hw = av_hwdevice_ctx_alloc(AV_HWDEVICE_TYPE_CUDA);
    if (!hw) return fail(e, AVERROR(ENOMEM), "hwdevice"), NULL;
    AVCUDADeviceContext *c = ((AVHWDeviceContext *)hw->data)->hwctx;
    c->cuda_ctx = ctx;
    c->stream = *stream;
    int ret = av_hwdevice_ctx_init(hw);
    if (ret < 0) {
        av_buffer_unref(&hw);
        return fail(e, ret, "hwdevice init"), NULL;
    }
    return hw;
}

static void stream_free(AVBufferRef *base, CUstream s) {
    if (!s) return;
    CUcontext old;
    cu.CtxPushCurrent(ctx_of(base));
    cu.StreamDestroy(s);
    cu.CtxPopCurrent(&old);
}

/// Importa en CUDA la memoria exportada por Vulkan. Si va bien, CUDA se queda con el descriptor `fd`.
int fg_import_fd(AVBufferRef *hw, int fd, uint64_t size, void **mem, uint64_t *ptr, char *err, int errlen) {
    Err e = {err, errlen};
    ExtMemHandle h = {.type = 1, .size = size, .flags = 1};
    h.handle.fd = fd;
    ExtMemBuffer b = {.size = size};
    CUexternalMemory m = NULL;
    CUdeviceptr p = 0;
    CUcontext old;
    int ret = 0;
    cu.CtxPushCurrent(ctx_of(hw));
    CUresult r = cu.ImportExternalMemory(&m, &h);
    if (r) {
        ret = cu_fail(e, "cuImportExternalMemory", r);
    } else if ((r = cu.ExternalMemoryGetMappedBuffer(&p, m, &b))) {
        cu.DestroyExternalMemory(m);
        cu_fail(e, "cuExternalMemoryGetMappedBuffer", r);
        ret = -2; // el fd ya es de CUDA: quien llama no debe cerrarlo
    }
    cu.CtxPopCurrent(&old);
    *mem = m;
    *ptr = p;
    return ret;
}

void fg_free_mem(AVBufferRef *hw, void *mem, uint64_t ptr) {
    CUcontext old;
    cu.CtxPushCurrent(ctx_of(hw));
    cu.MemFree(ptr);
    cu.DestroyExternalMemory(mem);
    cu.CtxPopCurrent(&old);
}

/// Copia los planos de un fotograma entre memorias y espera a que termine.
static CUresult copy_planes(CUcontext ctx, CUstream s, const Memcpy2D *planes, int n) {
    CUcontext old;
    cu.CtxPushCurrent(ctx);
    CUresult r = 0;
    for (int i = 0; i < n && !r; i++) r = cu.Memcpy2DAsync(&planes[i], s);
    if (!r) r = cu.StreamSynchronize(s);
    cu.CtxPopCurrent(&old);
    return r;
}

/// Lee memoria compartida a la CPU (solo para las pruebas).
int fg_read(AVBufferRef *hw, uint64_t src, uint8_t *dst, uint64_t len) {
    CUcontext old;
    Memcpy2D c = {.srcMemoryType = MEM_DEVICE, .srcDevice = src, .srcPitch = len, .dstMemoryType = MEM_HOST, .dstHost = dst, .dstPitch = len, .WidthInBytes = len, .Height = 1};
    cu.CtxPushCurrent(ctx_of(hw));
    CUresult r = cu.Memcpy2DAsync(&c, NULL);
    if (!r) r = cu.StreamSynchronize(NULL);
    cu.CtxPopCurrent(&old);
    return r;
}

// ---------------------------------------------------------------- NVENC

/// Lo que hay que codificar y cómo (EncSpec en zerocopy.rs).
typedef struct {
    const char *path, *encoder;
    const char *pixels;  // formato de píxel, con el nombre de ffmpeg
    const char *options; // líneas "opción=valor", como en encode_args (export.rs): las dos rutas deben dar el mismo vídeo
    const char *tag;     // etiqueta del códec en el contenedor, o NULL
    int w, h, fps_num, fps_den;
    int space, primaries, curve; // AVCOL_SPC, AVCOL_PRI y AVCOL_TRC
    int peak;                    // HDR10: nits de la pantalla para la que se ha hecho; 0 si no hay que decirlo
    uint32_t screen[4][2];       // y sus colores, como en P3_D65 de export.rs
} EncSpec;

/// Apunta en el códec la pantalla para la que se ha hecho un HDR10, como `-mastering_display`: va en el vídeo y en el contenedor.
static int mastered(AVCodecContext *x, const EncSpec *s) {
#if LIBAVCODEC_VERSION_MAJOR >= 62
    AVFrameSideData *side = av_frame_side_data_new(&x->decoded_side_data, &x->nb_decoded_side_data, AV_FRAME_DATA_MASTERING_DISPLAY_METADATA, sizeof(AVMasteringDisplayMetadata), 0);
    if (!side) return AVERROR(ENOMEM);
    AVMasteringDisplayMetadata *m = (AVMasteringDisplayMetadata *)side->data;
    memset(m, 0, sizeof *m);
    for (int i = 0; i < 2; i++) {
        m->display_primaries[1][i] = av_make_q(s->screen[0][i], 50000);
        m->display_primaries[2][i] = av_make_q(s->screen[1][i], 50000);
        m->display_primaries[0][i] = av_make_q(s->screen[2][i], 50000);
        m->white_point[i] = av_make_q(s->screen[3][i], 50000);
    }
    m->max_luminance = av_make_q(s->peak * 10000, 10000);
    m->min_luminance = av_make_q(1, 10000);
    m->has_primaries = m->has_luminance = 1;
    return 0;
#else
    return AVERROR(ENOSYS); // por las tuberías se avisa de que falta
#endif
}

typedef struct {
    AVBufferRef *base, *hw, *frames;
    CUstream stream;
    AVCodecContext *enc;
    AVFormatContext *mux;
    AVStream *st;
    AVPacket *pkt;
    int64_t n;
    int header;
} Enc;

void fg_enc_free(Enc *c) {
    if (!c) return;
    avcodec_free_context(&c->enc);
    if (c->mux) {
        if (c->mux->pb) avio_closep(&c->mux->pb);
        avformat_free_context(c->mux);
    }
    av_packet_free(&c->pkt);
    av_buffer_unref(&c->frames);
    av_buffer_unref(&c->hw);
    if (c->base) stream_free(c->base, c->stream);
    av_buffer_unref(&c->base);
    av_free(c);
}

Enc *fg_enc_open(AVBufferRef *base, const EncSpec *s, char *err, int errlen) {
    Err e = {err, errlen};
    int ret = 0;
    AVDictionary *opts = NULL;
    const char *what = "alloc";
    Enc *c = av_mallocz(sizeof *c);
    if (!c) return NULL;
    c->base = av_buffer_ref(base);
    if (!(c->hw = with_stream(base, &c->stream, e))) goto done;
    const AVCodec *codec = avcodec_find_encoder_by_name(s->encoder);
    if (!codec) {
        fail(e, 0, "libavcodec has no %s", s->encoder);
        goto done;
    }
    c->frames = av_hwframe_ctx_alloc(c->hw);
    AVHWFramesContext *f = (AVHWFramesContext *)c->frames->data;
    f->format = AV_PIX_FMT_CUDA;
    f->sw_format = av_get_pix_fmt(s->pixels);
    f->width = s->w;
    f->height = s->h;
    what = "hwframes";
    if ((ret = av_hwframe_ctx_init(c->frames)) < 0) goto bad;
    what = "output";
    if ((ret = avformat_alloc_output_context2(&c->mux, NULL, NULL, s->path)) < 0) goto bad;

    AVCodecContext *x = c->enc = avcodec_alloc_context3(codec);
    x->width = s->w;
    x->height = s->h;
    x->pix_fmt = AV_PIX_FMT_CUDA;
    x->sw_pix_fmt = f->sw_format;
    x->hw_frames_ctx = av_buffer_ref(c->frames);
    x->time_base = (AVRational){s->fps_den, s->fps_num};
    x->framerate = (AVRational){s->fps_num, s->fps_den};
    x->colorspace = s->space;
    x->color_primaries = s->primaries;
    x->color_trc = s->curve;
    x->color_range = AVCOL_RANGE_MPEG;
    what = "mastering display";
    if (s->peak && (ret = mastered(x, s)) < 0) goto bad;
    if (c->mux->oformat->flags & AVFMT_GLOBALHEADER) x->flags |= AV_CODEC_FLAG_GLOBAL_HEADER;
    what = s->options;
    if ((ret = av_dict_parse_string(&opts, s->options, "=", "\n", 0)) < 0) goto bad;
    what = s->encoder;
    if ((ret = avcodec_open2(x, codec, &opts)) < 0) goto bad;
    const AVDictionaryEntry *extra = av_dict_get(opts, "", NULL, AV_DICT_IGNORE_SUFFIX);
    if (extra) {
        fail(e, 0, "%s has no option %s", s->encoder, extra->key);
        goto done;
    }

    c->st = avformat_new_stream(c->mux, NULL);
    c->st->time_base = x->time_base;
    c->st->avg_frame_rate = x->framerate;
    avcodec_parameters_from_context(c->st->codecpar, x);
    if (s->tag) c->st->codecpar->codec_tag = MKTAG(s->tag[0], s->tag[1], s->tag[2], s->tag[3]);
    what = s->path;
    if ((ret = avio_open(&c->mux->pb, s->path, AVIO_FLAG_WRITE)) < 0) goto bad;
    if ((ret = avformat_write_header(c->mux, NULL)) < 0) goto bad;
    c->header = 1;
    c->pkt = av_packet_alloc();
    av_dict_free(&opts);
    return c;
bad:
    fail(e, ret, "%s", what);
done:
    av_dict_free(&opts);
    fg_enc_free(c);
    return NULL;
}

static int drain(Enc *c, Err e) {
    for (;;) {
        int ret = avcodec_receive_packet(c->enc, c->pkt);
        if (ret == AVERROR(EAGAIN) || ret == AVERROR_EOF) return 0;
        if (ret < 0) return fail(e, ret, "NVENC");
        c->pkt->stream_index = c->st->index;
        av_packet_rescale_ts(c->pkt, c->enc->time_base, c->st->time_base);
        if ((ret = av_interleaved_write_frame(c->mux, c->pkt)) < 0) return fail(e, ret, "mux");
    }
}

/// Codifica el fotograma que hay en `src` (memoria compartida), con cada plano en su sitio. Al volver, `src` se puede reutilizar.
int fg_enc_frame(Enc *c, uint64_t src, const uint64_t *offsets, const uint64_t *pitches, char *err, int errlen) {
    Err e = {err, errlen};
    AVFrame *f = av_frame_alloc();
    int ret = av_hwframe_get_buffer(c->frames, f, 0);
    if (ret < 0) {
        av_frame_free(&f);
        return fail(e, ret, "CUDA frame");
    }
    enum AVPixelFormat fmt = c->enc->sw_pix_fmt;
    int n = av_pix_fmt_count_planes(fmt), dx, dy;
    av_pix_fmt_get_chroma_sub_sample(fmt, &dx, &dy);
    Memcpy2D planes[4] = {0};
    for (int i = 0; i < n; i++)
        planes[i] = (Memcpy2D){
            .srcMemoryType = MEM_DEVICE, .srcDevice = src + offsets[i], .srcPitch = pitches[i],
            .dstMemoryType = MEM_DEVICE, .dstDevice = (CUdeviceptr)f->data[i], .dstPitch = f->linesize[i],
            .WidthInBytes = av_image_get_linesize(fmt, c->enc->width, i),
            .Height = i ? AV_CEIL_RSHIFT(c->enc->height, dy) : c->enc->height,
        };
    CUresult r = copy_planes(ctx_of(c->hw), c->stream, planes, n);
    if (r) {
        av_frame_free(&f);
        return cu_fail(e, "copy to NVENC", r);
    }
    f->pts = c->n++;
    f->duration = 1;
    f->colorspace = c->enc->colorspace;
    f->color_primaries = c->enc->color_primaries;
    f->color_trc = c->enc->color_trc;
    f->color_range = c->enc->color_range;
    ret = avcodec_send_frame(c->enc, f);
    av_frame_free(&f);
    if (ret < 0) return fail(e, ret, "NVENC");
    return drain(c, e);
}

int fg_enc_finish(Enc *c, char *err, int errlen) {
    Err e = {err, errlen};
    int ret = avcodec_send_frame(c->enc, NULL);
    if (ret < 0) return fail(e, ret, "NVENC flush");
    if (drain(c, e) < 0) return -1;
    if ((ret = av_write_trailer(c->mux)) < 0) return fail(e, ret, "trailer");
    return 0;
}

// ---------------------------------------------------------------- NVDEC + filtros

typedef struct {
    AVBufferRef *base, *hw;
    CUstream stream;
    AVFormatContext *in;
    AVCodecContext *dec;
    AVFilterGraph *graph;
    AVFilterContext *src, *sink;
    AVPacket *pkt;
    AVFrame *raw, *out;
    char filters[512];
    char said[256];  // la última queja del decodificador
    int64_t offset; // desplazamiento de -ss, en unidades de AV_TIME_BASE
    int st, w, h, have, eof_in, eof_dec, started;
} Dec;

void fg_dec_free(Dec *d) {
    if (!d) return;
    avfilter_graph_free(&d->graph);
    av_frame_free(&d->raw);
    av_frame_free(&d->out);
    av_packet_free(&d->pkt);
    avcodec_free_context(&d->dec);
    avformat_close_input(&d->in);
    av_buffer_unref(&d->hw);
    if (d->base) stream_free(d->base, d->stream);
    av_buffer_unref(&d->base);
    av_free(d);
}

/// Las quejas de nuestros decodificadores se guardan, para contarlas con el nombre del archivo; lo demás, como siempre.
static void listen(void *from, int level, const char *fmt, va_list args) {
    if (from && *(const AVClass **)from == avcodec_get_class()) {
        Dec *d = ((AVCodecContext *)from)->opaque;
        if (d) {
            if (level <= AV_LOG_ERROR) vsnprintf(d->said, sizeof d->said, fmt, args);
            return;
        }
    }
    av_log_default_callback(from, level, fmt, args);
}

/// La última queja del decodificador, o vacío.
const char *fg_dec_said(const Dec *d) {
    return d->said;
}

static enum AVPixelFormat pick_cuda(AVCodecContext *x, const enum AVPixelFormat *fmts) {
    for (; *fmts != AV_PIX_FMT_NONE; fmts++)
        if (*fmts == AV_PIX_FMT_CUDA) return *fmts;
    return AV_PIX_FMT_NONE; // sin NVDEC para este códec: que lo resuelva la ruta de tuberías
}

/// El grafo necesita el hw_frames_ctx del primer fotograma decodificado.
static int make_graph(Dec *d, Err e) {
    AVStream *st = d->in->streams[d->st];
    int ret;
    d->graph = avfilter_graph_alloc();
    AVBufferSrcParameters *p = av_buffersrc_parameters_alloc();
    p->format = d->raw->format;
    p->width = d->raw->width;
    p->height = d->raw->height;
    p->time_base = st->time_base;
    p->frame_rate = av_guess_frame_rate(d->in, st, NULL);
    p->sample_aspect_ratio = d->raw->sample_aspect_ratio;
    p->hw_frames_ctx = d->raw->hw_frames_ctx;
    p->color_space = d->raw->colorspace;
    p->color_range = d->raw->color_range;
#if LIBAVFILTER_VERSION_MAJOR >= 12
    p->chroma_location = d->raw->chroma_location;
#endif
    d->src = avfilter_graph_alloc_filter(d->graph, avfilter_get_by_name("buffer"), "in");
    ret = av_buffersrc_parameters_set(d->src, p);
    av_free(p);
    if (ret < 0 || (ret = avfilter_init_dict(d->src, NULL)) < 0) return fail(e, ret, "buffersrc");
    if ((ret = avfilter_graph_create_filter(&d->sink, avfilter_get_by_name("buffersink"), "out", NULL, NULL, d->graph)) < 0) return fail(e, ret, "buffersink");
    AVFilterInOut *o = avfilter_inout_alloc(), *i = avfilter_inout_alloc();
    *o = (AVFilterInOut){.name = av_strdup("in"), .filter_ctx = d->src};
    *i = (AVFilterInOut){.name = av_strdup("out"), .filter_ctx = d->sink};
    ret = avfilter_graph_parse_ptr(d->graph, d->filters, &i, &o, NULL);
    avfilter_inout_free(&i);
    avfilter_inout_free(&o);
    if (ret < 0) return fail(e, ret, "filters %s", d->filters);
    if ((ret = avfilter_graph_config(d->graph, NULL)) < 0) return fail(e, ret, "filter graph");
    return 0;
}

/// Deja en d->out el siguiente fotograma filtrado: 1 si lo hay, 0 al final, -1 si falla.
static int pull(Dec *d, Err e) {
    for (;;) {
        int ret;
        if (d->graph) {
            ret = av_buffersink_get_frame(d->sink, d->out);
            if (ret >= 0) return 1;
            if (ret == AVERROR_EOF) return 0;
            if (ret != AVERROR(EAGAIN)) return fail(e, ret, "filters");
        }
        if (d->eof_dec) return 0;
        ret = avcodec_receive_frame(d->dec, d->raw);
        if (ret >= 0) {
            if (d->raw->format != AV_PIX_FMT_CUDA) return fail(e, 0, "NVDEC did not take this stream");
            d->raw->pts = d->raw->best_effort_timestamp;
            if (!d->graph && make_graph(d, e) < 0) return -1;
            ret = av_buffersrc_add_frame(d->src, d->raw);
            if (ret < 0 && ret != AVERROR_EOF) return fail(e, ret, "buffersrc");
            continue;
        }
        if (ret == AVERROR_EOF) {
            d->eof_dec = 1;
            if (!d->graph) return 0;
            if ((ret = av_buffersrc_add_frame(d->src, NULL)) < 0) return fail(e, ret, "buffersrc flush");
            continue;
        }
        if (ret != AVERROR(EAGAIN)) return fail(e, ret, "NVDEC");
        if (d->eof_in) return fail(e, 0, "NVDEC stalled");
        while ((ret = av_read_frame(d->in, d->pkt)) >= 0 && d->pkt->stream_index != d->st) av_packet_unref(d->pkt);
        if (ret < 0) {
            d->eof_in = 1;
            avcodec_send_packet(d->dec, NULL);
            continue;
        }
        // Sin índice se cae en cualquier paquete, y NVDEC no empieza sin un fotograma clave.
        if (!d->started && !(d->started = d->pkt->flags & AV_PKT_FLAG_KEY)) {
            av_packet_unref(d->pkt);
            continue;
        }
        int64_t off = av_rescale_q(d->offset, AV_TIME_BASE_Q, d->in->streams[d->st]->time_base);
        if (d->pkt->pts != AV_NOPTS_VALUE) d->pkt->pts += off;
        if (d->pkt->dts != AV_NOPTS_VALUE) d->pkt->dts += off;
        ret = avcodec_send_packet(d->dec, d->pkt);
        av_packet_unref(d->pkt);
        if (ret < 0 && ret != AVERROR_INVALIDDATA) return fail(e, ret, "NVDEC packet");
    }
}

/// Mismo resultado que `decode_args` en ffmpeg.rs: -noaccurate_seek -ss y los mismos filtros, sin hwdownload. Decodifica ya el
/// primer fotograma, para que un códec sin NVDEC falle aquí y no a mitad del render.
Dec *fg_dec_open(AVBufferRef *base, const char *path, int track, double start, const char *filters, int w, int h, char *err, int errlen) {
    Err e = {err, errlen};
    int ret;
    Dec *d = av_mallocz(sizeof *d);
    if (!d) return NULL;
    d->base = av_buffer_ref(base);
    d->w = w;
    d->h = h;
    d->pkt = av_packet_alloc();
    d->raw = av_frame_alloc();
    d->out = av_frame_alloc();
    if (!(d->hw = with_stream(base, &d->stream, e))) goto done;
    if ((ret = avformat_open_input(&d->in, path, NULL, NULL)) < 0 || (ret = avformat_find_stream_info(d->in, NULL)) < 0) goto bad;
    const AVCodec *codec = NULL;
    if ((ret = d->st = av_find_best_stream(d->in, AVMEDIA_TYPE_VIDEO, track, -1, &codec, 0)) < 0) goto bad;
    AVStream *st = d->in->streams[d->st];
    // El que ffmpeg prefiere para AV1 es de CPU; NVDEC va con el suyo.
    if (st->codecpar->codec_id == AV_CODEC_ID_AV1 && avcodec_find_decoder_by_name("av1")) codec = avcodec_find_decoder_by_name("av1");
    for (unsigned i = 0; i < d->in->nb_streams; i++)
        if ((int)i != d->st) d->in->streams[i]->discard = AVDISCARD_ALL;

    int64_t ts = llrint(start * AV_TIME_BASE);
    // Como ffmpeg: en MPEG-TS y PS el tiempo empieza con la pista que se lee, y en lo demás, con el archivo.
    if (d->in->iformat->flags & AVFMT_TS_DISCONT && st->start_time != AV_NOPTS_VALUE) ts += av_rescale_q(st->start_time, st->time_base, AV_TIME_BASE_Q);
    else if (d->in->start_time != AV_NOPTS_VALUE) ts += d->in->start_time;
    int64_t seek = ts;
    if (!(d->in->iformat->flags & AVFMT_SEEK_TO_PTS) && st->codecpar->video_delay) seek -= 3 * AV_TIME_BASE / 23; // como ffmpeg
    if (start > 0 && (ret = avformat_seek_file(d->in, -1, INT64_MIN, seek, seek, 0)) < 0) goto bad;
    d->offset = -ts;

    d->dec = avcodec_alloc_context3(codec);
    if ((ret = avcodec_parameters_to_context(d->dec, st->codecpar)) < 0) goto bad;
    d->dec->pkt_timebase = st->time_base;
    d->dec->hw_device_ctx = av_buffer_ref(d->hw);
    d->dec->get_format = pick_cuda;
    d->dec->opaque = d;
    av_log_set_callback(listen);
    if ((ret = avcodec_open2(d->dec, codec, NULL)) < 0) goto bad;
    snprintf(d->filters, sizeof d->filters, "%s", filters);
    if ((ret = pull(d, e)) < 0) goto done;
    if (!ret) {
        fail(e, 0, "no frames in %s", path);
        goto done;
    }
    d->have = 1;
    return d;
bad:
    fail(e, ret, "%s", path);
done:
    fg_dec_free(d);
    return NULL;
}

/// Copia el siguiente fotograma, NV12 o tres planos enteros, a `dst` (memoria compartida): 1 si lo hay, 0 al final, -1 si falla.
int fg_dec_next(Dec *d, uint64_t dst, uint64_t pitch, char *err, int errlen) {
    Err e = {err, errlen};
    int ret = d->have ? 1 : pull(d, e);
    d->have = 0;
    if (ret <= 0) return ret;
    enum AVPixelFormat format = ((AVHWFramesContext *)d->out->hw_frames_ctx->data)->sw_format;
    int n = av_pix_fmt_count_planes(format), size = (av_pix_fmt_desc_get(format)->comp[0].depth + 7) / 8;
    Memcpy2D planes[3];
    for (int i = 0; i < n; i++)
        planes[i] = (Memcpy2D){.srcMemoryType = MEM_DEVICE, .srcDevice = (CUdeviceptr)d->out->data[i], .srcPitch = d->out->linesize[i], .dstMemoryType = MEM_DEVICE, .dstDevice = dst + pitch * d->h * i, .dstPitch = pitch, .WidthInBytes = d->w * size, .Height = n == 2 && i ? d->h / 2 : d->h};
    CUresult r = copy_planes(ctx_of(d->hw), d->stream, planes, n);
    av_frame_unref(d->out);
    return r ? cu_fail(e, "copy from NVDEC", r) : 1;
}
