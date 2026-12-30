/** The status and the headers of a refusal say enough to go on without its text. */
const TEXT_MS = 1_000;

/**
 * The body of a refusal, or an empty text when it breaks off or does not arrive soon.
 *
 * @internal
 */
export const refusalText = async (response: Response): Promise<string> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(''), TEXT_MS);
  });
  try {
    return await Promise.race([response.text(), late]);
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
};
