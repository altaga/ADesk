# ADesk privacy policy

Last updated: 21 December 2026

This policy covers the ADesk app for Jira and the services it uses. ADesk is a project for Atlassian Codegeist 2026.

## What ADesk stores

| Data | Where | How long |
|---|---|---|
| Chats, messages, approvals and audit events, with the Atlassian account ID of the person who acted | Forge Storage, hosted by Atlassian, separated by site | Until deleted in the app or removed by Atlassian after the app is uninstalled |
| Agent tasks: site and installation IDs, work item key, the text sent to the agent, its report, the token Jira sends so the agent can comment, and the Atlassian account ID of the person who approved or rejected an action | Cloudflare Durable Objects | No automatic deletion |
| Installation record: site ID, installation ID and site URL | Cloudflare D1 | Deleted when the app is uninstalled |
| Edge nodes paired with a site, and pairing codes with the account ID of the person who created them. Node tokens and codes are stored only as hashes | Cloudflare D1 | No automatic deletion |

Reports that ADesk posts in Jira stay in Jira, under the control of your site.

## What ADesk sends elsewhere

- **Cloudflare Workers AI** receives the prompt for cloud chat, diagnosis and code analysis. A prompt can contain work item text, Confluence runbook excerpts, node telemetry and source code excerpts.
- **Edge nodes** receive the commands and requests that you run, and the text of chats that use a local model.

ADesk does not sell data and does not use it for advertising.

## The shared evaluation node

Sites without their own node can use a shared evaluation node. Other sites use the same node, so they can see its files and the state of its services. Do not put personal or confidential data in commands or files on that node.

## Access and deletion

Uninstalling ADesk removes its access to your site. To ask for access to your data or for the deletion of data stored on Cloudflare, open an issue at <https://github.com/altaga/ADesk/issues>. Issues are public, so do not include personal or confidential data in them.
