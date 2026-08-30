export const makeGallerySerializer = () => {
  const tails = new Map();
  return async (key, operation) => {
    const previous = tails.get(key) ?? Promise.resolve();
    const running = previous.catch(() => {}).then(operation);
    tails.set(key, running);
    try {
      return await running;
    } finally {
      if (tails.get(key) === running) tails.delete(key);
    }
  };
};
