// Session storage has no read-modify-write primitive, so each record type gets
// its own queue. Independent keys therefore never contend with one another.
export function createSessionWriteQueue(): <Result>(operation: () => Promise<Result>) => Promise<Result> {
  let tail: Promise<unknown> = Promise.resolve();
  return (operation) => {
    const result = tail.then(operation, operation);
    // A failed storage operation must not block the following update.
    tail = result.catch(() => {});
    return result;
  };
}
