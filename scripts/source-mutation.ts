/** One deliberate mistake in the source that a named test must catch. */
export type SourceMutation = {
  id: string;
  file: string;
  /** Must occur exactly once in `file`. */
  before: string;
  after: string;
  testFile: string;
  /** Must start a test's title in `testFile`. */
  testName: string;
};

/** What makes a mutation test nothing, or null when it is sound. */
export async function mutationDrift(
  mutation: Pick<SourceMutation, "file" | "before" | "testFile" | "testName">,
): Promise<string | null> {
  const found = (await Bun.file(mutation.file).text()).split(mutation.before).length - 1;
  if (found !== 1) return `its text occurs ${found} times in ${mutation.file}`;
  return (await Bun.file(mutation.testFile).text()).includes(`test("${mutation.testName}`)
    ? null
    : `no test "${mutation.testName}" in ${mutation.testFile}`;
}
