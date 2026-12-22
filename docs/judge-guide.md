# ADesk step by step, with pictures

This guide shows where to click to use every part of ADesk on your own Jira site. The orange numbers in each picture match the numbers in the text.

You need a Jira Cloud site where you can install apps, and the installation link from the submission form. You do not need hardware, and **you do not need to install Docker or a server**. ADesk comes connected to a test server that our team hosts and keeps on. In the app it is called `adesk-shared-node`, the **shared evaluation node**.

| Part | Needs Rovo | Time |
|---|---|---|
| [1. Install ADesk](#1-install-adesk) | No | 2 minutes |
| [2. Create a work item](#2-create-a-work-item) | No | 1 minute |
| [3. Open the panel](#3-open-the-panel) | No | 1 minute |
| [4. Break it, diagnose it, approve the fix](#4-break-it-diagnose-it-approve-the-fix) | No | 2 minutes |
| [5. Run commands on the node](#5-run-commands-on-the-node) | No | 1 minute |
| [6. Ask ADesk a question](#6-ask-adesk-a-question) | No | 1 minute |
| [7. See the fleet and the audit log](#7-see-the-fleet-and-the-audit-log) | No | 1 minute |
| [8. Assign the work to ADesk EdgeOps](#8-assign-the-work-to-adesk-edgeops) | Yes | 3 minutes |
| [9. Talk to ADesk Triage in Rovo](#9-talk-to-adesk-triage-in-rovo) | Yes | 1 minute |
| [10. Use the MCP tools in your own Rovo agent](#10-use-the-mcp-tools-in-your-own-rovo-agent) | Yes | 3 minutes |

If you only have five minutes, do parts 1 to 4.

---

## 1. Install ADesk

Open the installation link and select **Get app** (1).

<p align="center"><img src="./images/guide/01-get-app.jpg" alt="Atlassian installation page of ADesk with the Get app button marked" width="720"></p>

Choose your Jira site (1), then select **Install** (2). The button turns blue after you choose a site.

<p align="center"><img src="./images/guide/02-choose-site.jpg" alt="Installation dialog with the site list and the Install button marked" width="560"></p>

Wait for **Installation successful**. It can take about a minute.

<p align="center"><img src="./images/judge-1-install.png" alt="Dialog that reports Installation successful" width="560"></p>

---

## 2. Create a work item

In Jira, select **Create** (1).

<p align="center"><img src="./images/guide/03-create.jpg" alt="Jira top bar with the Create button marked" width="640"></p>

Type this summary (1) and select **Create** (2):

```
Edge kiosk at the front desk stopped answering
```

<p align="center"><img src="./images/guide/04-create-dialog.jpg" alt="Create dialog with the summary and the Create button marked" width="640"></p>

Select **View Task** (1) in the message at the bottom left.

<p align="center"><img src="./images/guide/05-view-task.jpg" alt="Confirmation message with View Task marked" width="460"></p>

In a few seconds, ADesk comments on the work item with live readings from the node. If you do not see the comment, refresh the page.

<p align="center"><img src="./images/guide/06-triage-comment.jpg" alt="Comment from ADesk with node readings, a finding and evidence" width="480"></p>

---

## 3. Open the panel

Select the apps icon (1) next to the title, then **ADesk Edge Desk** (2). If Jira asks you to allow access, allow it. The first load can take about 20 seconds.

<p align="center"><img src="./images/guide/07-open-panel.jpg" alt="Work item with the apps icon and the ADesk Edge Desk entry marked" width="640"></p>

This is the panel:

<p align="center"><img src="./images/guide/08-panel-map.jpg" alt="ADesk Edge Desk with its eight main parts numbered" width="560"></p>

| Number | Name | What it does |
|---|---|---|
| 1 | Node list | Chooses the machine. Keep `adesk-shared-node (shared, online)` |
| 2 | **Inject Fault** | Stops a real process on the node, so that you have something to fix |
| 3 | **Diagnose** | Reads the live state and writes a brief with a proposed fix |
| 4 | **Recover** | Restarts the process. It is available only when the process is stopped |
| 5 | **Audit → Jira** | Posts the current evidence as a comment on the work item |
| 6 | Board | `ONLINE` when the node is connected |
| 7 | Kiosk | `RUNNING` or `STOPPED`, read from the process itself |
| 8 | HITL | Approvals that wait for a person (human in the loop) |

---

## 4. Break it, diagnose it, approve the fix

**Break it.** Select **Inject Fault** (1). Kiosk changes to `STOPPED` (2).

<p align="center"><img src="./images/guide/09-stopped.jpg" alt="Panel with Inject Fault and the STOPPED kiosk marked" width="560"></p>

If Kiosk was already `STOPPED`, another judge left it that way. Continue with the next step.

**Diagnose it.** Select **Diagnose** (1). In a few seconds, HITL shows `1 PENDING` (2): ADesk has a fix, but it does not run it without you.

<p align="center"><img src="./images/guide/10-pending.jpg" alt="Panel with Diagnose and the 1 PENDING approval marked" width="560"></p>

Scroll down in the panel to read the brief. Its numbers come from the node at that moment.

<p align="center"><img src="./images/guide/12-diagnosis.jpg" alt="Diagnosis with situation, evidence, root cause, remediation and authorization gate" width="480"></p>

**Approve it.** Continue down to **Pending HITL Approvals** and select **Approve & Run** (1). **Reject** (2) closes the request and runs nothing.

<p align="center"><img src="./images/guide/13-approve.jpg" alt="Pending approval with Approve and Run and Reject marked" width="560"></p>

**Refresh the page.** The work item is in **Done** (1) and Kiosk is `RUNNING` again (2).

<p align="center"><img src="./images/guide/14-done.jpg" alt="Work item in Done with the kiosk RUNNING, both marked" width="760"></p>

The approval, its result and a Jira comment stay as evidence:

<p align="center"><img src="./images/guide/20-audit.jpg" alt="Executed approval with its result, and the audit comment in Jira" width="480"></p>

---

## 5. Run commands on the node

In the panel, open **Shell & Files** (1), type `uname -a` (2) and select **Run** (3).

<p align="center"><img src="./images/guide/15-shell.jpg" alt="Shell and Files tab with the tab, the command box and the Run button marked" width="560"></p>

It only reads, so it runs at once:

<p align="center"><img src="./images/guide/16-shell-output.jpg" alt="Output of uname -a from the node" width="560"></p>

Now run `touch note.txt`. It would write a file, so the node does not run it. It goes to the approval queue:

<p align="center"><img src="./images/guide/17-shell-gated.jpg" alt="touch note.txt queued for approval instead of running" width="480"></p>

Open the **HITL** tab to decide: **Approve & Run** (1) or **Reject** (2).

<p align="center"><img src="./images/guide/18-hitl-tab.jpg" alt="HITL tab with the pending command and both buttons marked" width="480"></p>

ADesk records either decision and comments on the work item. This one was rejected:

<p align="center"><img src="./images/guide/19-rejected.jpg" alt="Command recorded as REJECTED" width="480"></p>

---

## 6. Ask ADesk a question

Open **Diagnose & Chat**, scroll to the text box, write a question (1) and select **Send** (2). For example:

```
Check the disk usage and the kiosk service status on this node
```

<p align="center"><img src="./images/guide/21-chat-ask.jpg" alt="Chat box with a question and the Send button marked" width="560"></p>

ADesk runs the checks on the node, then answers from their output. The output stays under the answer, so you can compare them:

<p align="center"><img src="./images/guide/22-chat-answer.jpg" alt="Answer with disk usage and kiosk state above the real command output" width="480"></p>

---

## 7. See the fleet and the audit log

In the Jira sidebar, open **Apps** (1), then **ADesk Fleet & Approvals** (2).

<p align="center"><img src="./images/guide/23-global-open.jpg" alt="Jira sidebar with Apps and ADesk Fleet and Approvals marked" width="320"></p>

This page has everything for the whole site. After you select a section, scroll down to see it.

<p align="center"><img src="./images/guide/24-global-page.jpg" alt="ADesk Fleet and Approvals with its five sections numbered" width="720"></p>

| Number | Section | What it shows |
|---|---|---|
| 1 | **Desk Chat** | The same conversations as in the panel |
| 2 | **Machine Shell** | Commands on the node, with the same approval rule |
| 3 | **Board & Ollama** | Live readings and the local AI models of the node |
| 4 | **Fleet** | The nodes your site can use |
| 5 | **Approvals & Audit** | Every request and its decision |

**Fleet:**

<p align="center"><img src="./images/guide/26-global-fleet.jpg" alt="Fleet table with adesk-shared-node online" width="720"></p>

**Approvals & Audit:**

<p align="center"><img src="./images/guide/25-global-audit.jpg" alt="List of rejected and executed approvals" width="720"></p>

---

## 8. Assign the work to ADesk EdgeOps

*Needs Rovo.* ADesk EdgeOps is a remote agent that takes a Jira work item, diagnoses it and waits for your answer. The pictures in parts 8 to 10 come from our development site, which has Rovo.

First, prepare a fault: create a new work item (part 2), open the panel (part 3) and select **Inject Fault**.

Then select the **Agents** icon (1) next to the title and choose **ADesk EdgeOps** (2).

<p align="center"><img src="./images/guide/27-assign-edgeops.jpg" alt="Agents menu with ADesk EdgeOps marked" width="400"></p>

You can also use the **Assignee** field: type `ADesk` (1) and choose **ADesk EdgeOps** (2).

<p align="center"><img src="./images/guide/28-assign-field.jpg" alt="Assignee field with ADesk EdgeOps marked" width="480"></p>

A session appears under **Agent sessions**. Open it and wait for the proposal. Then type `approve` in the box (1) and send it. Type `reject` to cancel. Any other answer runs nothing.

<p align="center"><img src="./images/guide/29-edgeops-proposal.jpg" alt="Proposal from ADesk EdgeOps with the reply box marked" width="400"></p>

EdgeOps restarts the service, reports the result, comments on the work item and moves it to Done.

<p align="center"><img src="./images/guide/30-edgeops-done.jpg" alt="ADesk EdgeOps reports that the kiosk service is running again" width="440"></p>

---

## 9. Talk to ADesk Triage in Rovo

*Needs Rovo.* Select **Ask Rovo** (1), open the agent list (2), search for `ADesk` (3) and choose **ADesk Triage** (4).

<p align="center"><img src="./images/guide/31-ask-rovo.jpg" alt="Rovo chat with the four steps to choose ADesk Triage marked" width="480"></p>

Select one of its suggestions, or write your own question:

<p align="center"><img src="./images/guide/32-triage-home.jpg" alt="ADesk Triage start screen with three suggestions" width="420"></p>

For example, write this (1) and send it (2):

```
Show the live telemetry of adesk-shared-node
```

<p align="center"><img src="./images/guide/33-triage-ask.jpg" alt="Rovo prompt with the question and the send button marked" width="480"></p>

The answer comes from the node, through the ADesk actions:

<p align="center"><img src="./images/guide/34-triage-answer.jpg" alt="Table with status, uptime, CPU, memory and disk of the shared node" width="420"></p>

---

## 10. Use the MCP tools in your own Rovo agent

*Needs Rovo.* ADesk Edge MCP offers its 10 tools to any agent that you build in Rovo Studio.

1. Select **Ask Rovo**, open the agent list and select **Create agent**, then **Start from blank**.
2. Select **Add tools**. Under **Connected apps**, choose **ADesk**. These are the ADesk tools:

<p align="center"><img src="./images/guide/35-mcp-tools.jpg" alt="Rovo Studio tool picker with ADesk selected under Connected apps and its tools listed" width="640"></p>

3. Select **List Edge Nodes** and **Get Node Telemetry**, then **Add**. Both only read.
4. Select **Test**. You do not need to publish the agent. Write this and send it:

```
List the edge nodes, then get the live telemetry of adesk-shared-node
```

The agent calls both tools and answers with the live state of the node:

<p align="center"><img src="./images/guide/36-mcp-answer.jpg" alt="Answer with the uptime, memory, disk and collection time of adesk-shared-node" width="420"></p>

---

## If something looks different

| You see | Do this |
|---|---|
| No comment from ADesk on the new work item | Refresh the page. Use the word *edge* or *kiosk* in the summary |
| Kiosk is already `STOPPED` | Another judge left it that way. Continue with **Diagnose** |
| Kiosk changes while you work | The node is shared, and another judge is using it. Select **Inject Fault** again |
| The work item still says *To Do* after you approve | Refresh the page |
| **Recover** is dimmed | The kiosk is running, so there is nothing to recover |
| No **Ask Rovo** button, or no **ADesk EdgeOps** | Your site does not have Rovo active. Parts 1 to 7 still work. If you activate Rovo later, reinstall ADesk so that its agents register |

Names, account IDs and site addresses are hidden in the pictures.

[Back to the README](../README.md#16-for-codegeist-judges)
