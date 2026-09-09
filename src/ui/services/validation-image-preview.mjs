// A URL is transferred to the caller only after the browser can display it.
export function loadValidationImagePreview(file, {
  ImageType = globalThis.Image, urls = globalThis.URL, timeoutMs = 15_000,
} = {}) {
  return new Promise((resolve, reject) => {
    const url = urls.createObjectURL(file);
    const image = new ImageType();
    let finished = false;
    const finish = (error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      image.onload = null;
      image.onerror = null;
      if (error) {
        urls.revokeObjectURL(url);
        image.src = '';
        reject(error);
      } else resolve({ url, name: file.name });
    };
    const timer = setTimeout(() => finish(new Error('图片读取超时，请换一张图片重试')), timeoutMs);
    image.onload = () => finish(image.naturalWidth > 0 && image.naturalHeight > 0
      ? null : new Error('图片尺寸无效，请选择完整的图片文件'));
    image.onerror = () => finish(new Error('图片无法解码，请选择完整的图片文件'));
    image.src = url;
  });
}
