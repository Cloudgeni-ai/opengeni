---
---

The headless sandbox image, the compute default, now ships Docker Engine with Compose and Buildx. A sandbox has no service manager, so the first docker command that needs the engine starts it (`/usr/local/bin/docker`, ahead of the CLI) in a session of its own with a clean environment, and later commands reuse it; boxes that never run docker don't start it. Agents can now run a project's own containers, such as PostgreSQL test fixtures or `docker compose up`, inside a compute sandbox instead of moving to a Connected Machine. Where the engine cannot run, the command fails at once with the engine's last log lines. The desktop image is unchanged.
