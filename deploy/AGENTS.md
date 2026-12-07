# Instructions for agents setting up Opengeni

Read [README.md](README.md) first: it holds the questions and the layouts.

- Ask the README's questions before choosing anything; don't guess the
  platform, sign-in or model provider. Write the answers and the chosen
  layout into the handoff.
- Configure through variables and values files. Don't edit the Terraform
  roots, the bootstrap scripts or the chart for one customer; if something
  is missing, say so.
- Pin everything: `opengeni_ref` as a full commit, image tags that match
  it, image digests, and the host bundle with its SHA-256.
- Never write secrets into files you commit or into Terraform variables
  files: pass keys through `TF_VAR_*` or the cloud's secret store. The
  `vm` roots store the model key write-only in the cloud's secret store.
- Keep Terraform state in a remote backend the customer owns. Some settings
  are fixed after the first apply (the plan says which); changing one means
  destroy and re-create, which loses the Opengeni VM's data.
- Verify with a real agent turn in a sandbox (README, Verify), not only a
  successful apply.
- For a test install, tag what you create, delete it with `terraform
  destroy`, and confirm by listing the cloud's resources.
- Hosts need nested virtualization (or bare metal): on AWS C8i, M8i or R8i,
  on GCP N2 or similar with nested virtualization on, on Azure Dv5, Ev5 or
  Dsv6 (without Trusted Launch).
