export const mapWithConcurrency = async (values, concurrency, operation) => {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 64) {
    throw new TypeError('concurrency must be an integer from 1 to 64');
  }
  if (typeof operation !== 'function') throw new TypeError('operation must be a function');
  const items = Array.from(values);
  const results = new Array(items.length);
  let cursor = 0;
  let failure = null;

  const worker = async () => {
    while (!failure) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      try {
        results[index] = await operation(items[index], index);
      } catch (error) {
        if (!failure) failure = error;
      }
    }
  };

  await Promise.all(Array.from(
    { length: Math.min(concurrency, items.length) },
    () => worker()
  ));
  if (failure) throw failure;
  return results;
};
