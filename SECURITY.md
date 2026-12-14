# Security policy

## Report a vulnerability privately

[Report a vulnerability to the LoRA Pilot maintainers](https://github.com/vavo/lora-pilot/security/advisories/new) through GitHub. You can also open the repository’s [Security tab](https://github.com/vavo/lora-pilot/security) and choose **Report a vulnerability**.

Keep the details out of public issues, discussions and pull requests. You can report a suspected vulnerability on the version where you found it. You don't need to upgrade first.

### What to include

- What happened, what you expected and who could be affected.
- The smallest reproduction you can provide safely using data and systems you control.
- The affected component, such as ControlPilot, MCP, the ComfyUI gateway, a dataset import or the container build.
- Your deployment method, such as Docker Compose or RunPod, and whether you used a direct port or a proxy.
- Your source commit or image digest, if available. Include the image tag and build date if that is all you have. ControlPilot’s **Build & diagnostics** panel can help identify the build.
- Any relevant customizations, including custom nodes or a modified configuration. Describe the settings without sharing credentials.

**Never attach a complete workspace, environment file or private dataset.** Remove access tokens, cookies, passwords, private URLs, identifying metadata and unrelated personal data from screenshots and logs. Use synthetic examples when possible. If a credential was exposed, revoke or rotate it with its provider.

## Supported versions

Security fixes target the current code on `main` first. We assess reports from older releases and customized environments when the issue may affect maintained LoRA Pilot code. We do not guarantee backports or fixes for downstream forks.

A [GitHub release](https://github.com/vavo/lora-pilot/releases), a source commit and a published Docker image can differ. The `stable`, `latest` and `dev` tags can move. Use the affected and fixed revisions in the advisory to identify whether a particular build includes a fix.

## Scope

Report issues in LoRA Pilot code, packaging, dependency selection and documented deployment defaults. This includes access controls, workspace file handling, MCP grants, service routing, model downloads, and how LoRA Pilot configures or exposes bundled tools.

For an issue confined to a third-party tool, custom node or hosting provider, use that project's private reporting process. If the way LoRA Pilot ships or integrates the component contributes to the risk, report that here too. If you're unsure which component is responsible, tell us what you observed.

## Testing and disclosure

Test only on systems and data you own or have explicit permission to use. Avoid service disruption, resource exhaustion, social engineering and access to other people's data. Stop if you encounter private information and describe the circumstances without copying the data.

We aim to acknowledge reports within **five business days**. We may ask for more details. If we confirm the issue, we'll work with you on a fix and disclosure timing. If we decline the report, we'll explain why when possible.

Please coordinate public disclosure with the maintainers so users have time to apply a fix or mitigation. Check [security advisories](https://github.com/vavo/lora-pilot/security/advisories) and [release notes](https://github.com/vavo/lora-pilot/releases) for affected builds, fixes and upgrade instructions.
