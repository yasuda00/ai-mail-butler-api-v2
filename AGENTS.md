# Mail Butler build scope

- Build the requested feature end to end, not an unrequested pilot or a reduced milestone. Implementation order is not delivery scope.
- Use Composio Platform for email integration, including Gmail account linking and mailbox operations. Before planning, implementing, or debugging email integration, read the repo-local [Composio skill](.agents/skills/composio/SKILL.md) and its [Platform reference](.agents/skills/composio/references/platform.md). Use them as references; this does not authorize running remote installers, provisioning accounts, or accessing a live mailbox.
- When rebuilding the agent, linked Gmail means the agent can perform the mailbox operations the user asks for, within their granted permissions and Google's supported interfaces. Plan against the full capability inventory, including writes, not just search and summaries. Enforce authorization and action review in the backend.
- Skip synthetic email testing. After the build is ready, give the user step-by-step instructions to configure and connect their real Gmail account and OpenRouter key, exercise the implemented features, and verify the expected results. The user runs live acceptance; do not access their Gmail or use their OpenRouter key on their behalf. Report local build checks separately from live verification.

## Global Rules for Mastra (Apply to Every Phase)

1. **Mastra v1 only:** Use only Mastra v1 APIs documented at https://mastra.ai/docs. Never use `/docs/v0` APIs.
2. **Verify docs before coding:** Check `node_modules/@mastra/core/dist/docs/` and the installed TypeScript types first. If the local references are missing or insufficient, fetch the relevant official v1 documentation page before coding.
3. **Install the Mastra skill (recommended):** If the skill is not already installed and the environment supports it, run `npx skills add mastra-ai/skills --skill mastra` from the repository root.

# Graphify

- Before tracing unfamiliar code, mapping dependencies, or assessing change impact, query the local Graphify index from the repository root. Use `.venv/Scripts/graphify.exe` on Windows or `.venv/bin/graphify` on macOS/Linux, for example `query "mountAuthRoutes" --depth 1 --budget 1200`. Verify relevant results against source; inferred edges are leads, not proof.
- If `graphify-out/graph.json` is missing or the source being investigated changed, run `extract . --code-only` and then `cluster-only . --no-label` with that executable. Set `PYTHONUTF8=1` for Graphify commands on Windows. Analyze Prisma schema and docs directly; the graph does not index them in this mode.
- On a fresh checkout, run `python -m venv .venv` and install `"graphifyy[sql]==0.9.129"` with the venv Python (`.venv/Scripts/python.exe -m pip install` on Windows, `.venv/bin/python -m pip install` on macOS/Linux). If Graphify is unavailable or misses a symbol, use normal source search. Keep the graph local and use code-only extraction.
