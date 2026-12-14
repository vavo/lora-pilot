# Getting help with LoRA Pilot

**Suspect a vulnerability?** [Report it privately](https://github.com/vavo/lora-pilot/security/advisories/new). Keep details out of public issues and discussions. See [SECURITY.md](SECURITY.md).

## Choose a channel

| What you need | Where to go |
| --- | --- |
| Help setting up a GPU, model, dataset or trainer | [FAQ](https://github.com/vavo/lora-pilot/wiki/FAQ) and [Q&A](https://github.com/vavo/lora-pilot/discussions/categories/q-a) |
| Help with a failed run or download | [Troubleshooting](https://github.com/vavo/lora-pilot/wiki/Troubleshooting) and [known issues](https://github.com/vavo/lora-pilot/wiki/Known-Issues) |
| A reproducible bug or incorrect documentation | [Search existing issues](https://github.com/vavo/lora-pilot/issues) or [open a report](https://github.com/vavo/lora-pilot/issues/new/choose) |
| Feedback on an early idea | [Ideas](https://github.com/vavo/lora-pilot/discussions/categories/ideas) and the [roadmap](https://github.com/vavo/lora-pilot/wiki/Roadmap) |
| A specific feature with a clear use case | [Feature request](https://github.com/vavo/lora-pilot/issues/new?template=02-feature.yml) |
| A code or documentation change | [Contributing](CONTRIBUTING.md) |

## What helps reproduce a problem

1. Open **Build & diagnostics** in ControlPilot and choose **Copy diagnostics**. On newer builds, open the jobs tray and select **Diagnostics**. If ControlPilot won't start, include the image tag or digest and the first startup error instead.
2. Describe your setup. Include the GPU, deployment method, affected service and model variant when relevant.
3. List the shortest steps that reproduce the problem, what you expected and what you saw. For training failures, include the stage and the first relevant error from the run log.

Review everything before posting. Remove private URLs, personal details, access tokens and credentials. Keep raw logs, private datasets, workspace backups and `.env` files out of public reports.
