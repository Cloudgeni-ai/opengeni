/** Docker Desktop names this machine; Docker Engine on Linux only gives it an address. */
export async function hostAddressFromContainers(): Promise<string> {
  if (process.platform !== "linux") return "host.docker.internal";
  const inspect = Bun.spawn(
    ["docker", "network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"],
    { stdout: "pipe", stderr: "inherit" },
  );
  const [stdout, exitCode] = await Promise.all([
    new Response(inspect.stdout).text(),
    inspect.exited,
  ]);
  const address = stdout.trim();
  if (exitCode !== 0 || !address) throw new Error("Docker's bridge network has no gateway address");
  return address;
}
