<div align="center">

<img src="desktop/src-tauri/icons/128x128@2x.png" width="88" alt="Trylo" />

# Trylo 2.0

**Turn work into experience. Bring experience back to work.**

A personal agent for ongoing collaboration across code, documents, browsers and real deliverables.

Central learning Beta · New Desktop · Independent next-generation Trylo CLI

[Download](https://trylocode.me/download/desktop/) · [GitHub Releases](https://github.com/ylz92871-dotcom/trylo/releases/tag/desktop-v2.3.0) · [Release notes](docs/release/DESKTOP_2_3_0.md) · [简体中文](README.md)

</div>

![The new Trylo 2.0 workbench: projects, tasks and Code / Work entry points](docs/images/v2/desktop-home.png)

The latest Windows release, **2.3.0**, updates the central learning system, local video editing and embodied simulation tools, and fixes recovery and background-task issues. See the [release notes](docs/release/DESKTOP_2_3_0.md) (in Chinese).

## Central learning, now in Beta

Trylo 2.0 is a major release. It brings a redesigned workbench, preview experience, context handling and native tools, with the **central learning system released as the core capability of this release, available as an experimental feature**.

We want a personal agent that works with you over time to turn experience from one task into practices for the next: which steps helped, where a tool needs improvement, what makes a deliverable acceptable, and when an earlier method should be revised.

Central learning is organized around these questions. It reads task materials with provenance, user corrections and usage feedback, forms learning intents with purposes and conditions, coordinates the relevant subsystems, and returns outputs to their original task and learning entry points. Later adoption and feedback continue to inform revision.

![Central learning architecture: sources, central coordination, user and agent subsystems, adoption and feedback loop](docs/images/v2/central-learning.svg)

| Layer | Responsibility |
| --- | --- |
| **Central learning** | Identify learning opportunities, maintain purposes and conditions, and decide whether to continue, wait, consult or dispatch; coordinate learning within user-authorized resources. |
| **User learning** | Understand collaboration preferences and corrections; keep the evidence and let the user decide collection, application and disablement. |
| **Tool learning** | Turn tool usage and failures into improvement opportunities, connecting production, review and usage feedback. |
| **Method learning** | Organize reusable steps, applicability conditions and counterexamples so later tasks can refer to and revise the practice. |
| **Workflow learning** | Associate steps, calls and artifacts from successful or failed execution receipts, and reuse them in new tasks when their conditions match. |
| **Collaboration learning** | Learn from role division, handoffs and shared progress across tasks. |
| **Skill learning** | Connect skill discovery, adoption and feedback to manage reusable capabilities. |
| **Check learning** | Enabled separately with CLI `--check-learning`; uses independent checkers to provide evidence for new results. |
| **Shared boundary** | Original execution, tool permissions and review of learning outputs each keep their own authority; central learning never widens operation permissions by itself. |

**Beta / experimental feature.** Enable or disable it in **Settings → Learning → Central learning**; it is off by default. After first activation it starts with the next normal task; existing workspaces can resume their saved learning configuration. Saving it as off stops the current workspace's central learning background while retaining existing experience. You control the cumulative token and call authorization; background learning may continue or wait after a normal task ends. Independent user-learning and other learning options still follow their own settings.

Some controlled learning, adoption and feedback paths are wired up. Continuous operation, cross-domain generalization and long-term benefit still need real-world testing. Subsystems are available according to their actual state; check learning is enabled separately with CLI `--check-learning`. This release does not treat record counts as learning outcomes or promise that every learning attempt helps. It is a system for learning work experience and strategies; it does not automatically train model weights.

### How the central learning system is implemented

Central learning is not a summarization step tacked onto the end of a task. Trylo separates the current task and long-running learning into two loops: the execution loop owns the current task's model, tools, permissions, cancellation and terminal state; the learning loop is owned by the central learning board (Board), which holds learning purposes, materials, budget and adoption feedback, and decides within authorized resources whether to continue, wait or dispatch domain learning. The two loops share facts without rewriting each other's state.

The implementation has four layers:

- **Material intake**: task records, tool results, user corrections and adoption feedback are first committed to their original records. Source changes produce notices saved to the workspace runtime intent; when the background worker is offline or restarted, pending references are read in batches. Materials with session and turn addresses are still read through the original session's workspace and privacy checks; one temporarily unavailable source does not block other materials.
- **Central deliberation**: the central runtime maintains learning purposes, applicability conditions, existing knowledge, open questions, continuation conditions and source references. On each step the model proposes the next action; the host validates it and executes only four operation kinds: think, read, consult or dispatch. Other cases become waits for facts, usage feedback, resources or an explicit time. Judgments, spending and outcomes are durably recorded by the host rather than taken from model self-report.
- **Domain handoff**: central learning dispatches work to user learning or the relevant Agent subsystem. User learning and method, workflow, tool, skill and collaboration learning each keep their own state ownership, trial and feedback flows; check learning is enabled separately via CLI `--check-learning`. Central learning only provides authorized coordination and resources; it is not a second permission system. Whether a domain output is adopted or a tool may run still goes through existing review and permission chains.
- **Budget and recovery**: on first activation each workspace creates one cumulative token, call and step authorization held by the original CLI learning ledger; it is not reset when a task ends or the process restarts. A single workspace-level owner advances and wakes the background runtime; unknown spending stays unknown and committed state can be recovered. Saving the feature as off stops that workspace's background runtime while retaining materials and learning records.

| Code entry | Responsibility |
| --- | --- |
| `new trylo cli/src/internal/learning/central/runtime/` | Shared contracts for materials, learning intents, operations, waits and returned results; runtime ledger and recovery state |
| `new trylo cli/src/internal/integration/central-learning/` | Central runtime driver, model deliberation, budget accounting, domain dispatch and result collection |
| `new trylo cli/src/internal/adapters/central-learning-runtime/` | Workspace background runtime wake-up, single owner and restart recovery |
| `new trylo cli/src/internal/learning/control/`, `new trylo cli/src/internal/learning/agent/subsystems/` | Learning control plane, shared ledger and domain learning implementations |
| Shared Desktop settings page and CLI workspace background control interface | Enable, stop, configure and inspect central learning; Code and Work read the same settings |

For the full mechanism, authorization and current boundaries, see [Central Learning 2.0 Beta](docs/architecture/CENTRAL_LEARNING_2_0.md); for module ownership, see [Project structure and module responsibilities](docs/architecture/README.md).

## From idea to deliverable

### See deliverables in documents

Conversations, tool results and document previews sit side by side. After writing, open, inspect and revise the deliverable so the task has a clear landing point.

![Work task with a PDF document preview](docs/images/v2/document-preview.png)

### Keep creating in previews

Web pages are interactive, and code and outputs can be inspected back and forth. This release improves previews for several file types, resource loading and display, reducing interruptions from switching between applications.

![Interactive web preview in a Code task](docs/images/v2/interactive-preview.png)

### Tools at the work site

Built-in browser, file, command and desktop tools connect to real work. Native tool behavior and error feedback are further refined; whether an action may run still depends on platform capability, model configuration and your authorization.

![A real 3D web task in the native browser](docs/images/v2/native-browser-3d.png)

### Long tasks with context to continue

The new CLI improves context estimation, compaction, usage presentation and task continuation, and fixes several known execution issues. This work builds on earlier rounds of stress and long-task testing; model and task differences still affect actual behavior.

![Long-task completion and conversation navigation](docs/images/v2/conversation-bookshelf.png)

## Choose your platform

| Platform | This release |
| --- | --- |
| **Windows x64** | Desktop **2.3.0**, the platform updated in this release. |
| **macOS Apple Silicon** | **First Beta**. Currently only an Apple Silicon build is available; platform adaptation is still early and substantial issues are expected. |
| **Linux x86_64** | **First Beta**, Debian package; built against Ubuntu 24.04 / X11. Other distributions and Wayland still need testing, and substantial issues are expected. |
| **Android** | Existing release remains available for pairing with an online Desktop to continue tasks. |

**[Download from the website](https://trylocode.me/download/desktop/)** · [Release assets and SHA-256](https://github.com/ylz92871-dotcom/trylo/releases/tag/desktop-v2.3.0)

Desktop 2.0 uses only the independently developed new Trylo CLI; the old CLI is retired and engine switching is no longer offered. Quit Trylo before installing on Windows; signing, system compatibility and permission experience for the first macOS/Linux Beta still need improvement.

## Invite-only testing

Invitations come in standard and selected-tester tiers. Daily token quotas are provided during testing, and the flagship model pool plus related limited API benefits are available to selected testers.

We are inviting people who will use Trylo for real work, record issues and provide feedback to help shape the next generation of personal agents.

The flagship pool includes **Kimi 3.1 Pro, DeepSeek V4.11017 (original provider), Qwen 3.8 Max and GLM 5.3**, alongside limited **Seedance 2.5 video, Seedream 5.0 Pro image, and Doubao Seed 2.1 Pro language API** quotas.

<sub>Exact models, availability and quotas follow the invitation notice and current supply.</sub>

Email **[ylz92871@gmail.com](mailto:ylz92871@gmail.com?subject=Trylo%202.0%20testing%20application)** with your use case, operating system and feedback plan. Applications are reviewed manually; invitations are sent by email.

[Learn about the testing program](https://trylocode.me/release/2.0/#beta)

## Source development across platforms

Windows, Mac and Linux share the same main line and common function modules. The public repository currently exposes the platform integration entry points; complete native macOS/Linux adaptation still needs to be merged. Existing Beta installers retain their recorded release provenance and validation scope.

| Platform | Development guide |
| --- | --- |
| Windows | [Development and build](docs/development/windows.md) |
| macOS | [macOS integration](docs/development/macos.md) |
| Linux | [Linux integration](docs/development/linux.md) |

[Project structure and module responsibilities](docs/architecture/README.md)

## Developer entry points and public scope

This repository publishes core source code and the shared architecture across platforms. Windows is integrated; complete native macOS/Linux adaptation continues along the shared main line, and existing Beta installers retain their release records. **Website and web source code are internal and not open source.** Development processes, real sessions, credentials, research checkouts and `_workspace/` are not part of the public repository.

| Directory | Contents |
| --- | --- |
| `new trylo cli/` | The independent next-generation CLI / TUI, execution, context, tools and learning system. |
| `desktop/` | Windows Desktop workbench, previews and native host. |
| `desktop-services/` | Local services, tool bridges and toolchain source notes. |
| `mobile-app/` | Mobile engineering project. |
| `remote-relay/` | Public source portion of remote connectivity and supporting services. |
| `docs/` | Architecture, usage guides and release notes. |

Build entry points are in [Desktop](desktop/README.md), [CLI](new%20trylo%20cli/README.md) and each project's dependency manifests. Third-party tools, fonts, codecs and other distributed components retain their own licenses; matching source and license materials for released binaries accompany the release assets.

See [LICENSE](LICENSE) for project licensing and [NOTICE](NOTICE) for third-party notices.