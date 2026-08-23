export const MAX_IMAGE_QUEUE_BYTES = 64 * 1024 * 1024;

export const imageQueueJsonByteLength = (queue) => Buffer.byteLength(
  `${JSON.stringify(queue, null, 2)}\n`,
  'utf8'
);

export const assertImageQueueByteSize = (queue) => {
  const size = imageQueueJsonByteLength(queue);
  if (size > MAX_IMAGE_QUEUE_BYTES) {
    const error = new Error(
      `出图队列序列化后为 ${(size / 1024 / 1024).toFixed(1)} MiB，超过 64 MiB 安全上限；请拆分资产批次或精简制作说明`
    );
    error.code = 'IMAGE_QUEUE_TOO_LARGE';
    throw error;
  }
  return size;
};
