// Lo que esbuild pone en el código de un proyecto para una página en lugar de algunas de sus globales (ver projectBuild en project.mjs).
export { fetch } from "fullgpu:env";
export { createElement as fullgpuElement, createElementNS as fullgpuElementNS, Image, OffscreenCanvas } from "fullgpu:canvas";
