# Arquitectura de ADesk

## 1. Planos del sistema

| Plano | Ubicación | Responsabilidad |
|---|---|---|
| **Atlassian Forge + Forge Storage** | `apps/forge/` | Superficies UI en Jira (`jira:issuePanel`, `jira:globalPage`), agente Rovo (`rovo:agent`), skill (`rovo:skill`), acciones (`action`), servidor MCP (`rovo:mcp`), lectura/comentarios Jira & Confluence y almacenamiento nativo en `@forge/kvs` (`chats`, `messages`, `approvals`, `audit`). |
| **Túnel Edge (Cloudflare Free Tier)** | `apps/cloud/` | Worker `adesk-relay` + Durable Object `NodeRelay` (WebSocket saliente zero-inbound), registro de nodos y pairing (`nodes`, `pairing_codes` con hashes SHA-256) y Workers AI Free Tier para nodos sin Ollama local. |
| **Edge Daemon** | `apps/node-agent/` | Conexión WebSocket saliente hacia `/ws/node` con `X-Node-Id` + `X-Node-Token`, reenvío restringido a loopback (`/health` y `/api/*`). |
| **Edge Runtime** | `apps/edge-api/` | FastAPI local en `127.0.0.1:8000` protegido por token bearer en tiempo constante: telemetría real, lectura path-safe del workspace y ejecución con guardrails HITL. |
| **Reproducible Node** | `apps/node-emu/` | Contenedor Docker con workspace Git preconfigurado (`app.py`, `service.yaml`, `runbook-notes.md`, `README.md`) y scripts de onboarding en 1 comando (`scripts/onboard-local-node.ps1` / `.sh`). |

## 2. Seguridad Zero Trust, Data Residency y Fail-Closed

1. **Data Residency en Atlassian:** Las conversaciones, decisiones HITL y bitácora de auditoría viven exclusivamente en **Forge Storage (`@forge/kvs`)** aisladas por tenant (`cloudId`); ningún dato corporativo de tickets o aprobaciones se persiste en el relay externo.
2. **Sin puertos entrantes en el nodo:** El daemon marca hacia afuera (`wss://<relay>/ws/node`). Si el socket está desconectado, el relay falla cerrado con `503 NODE_OFFLINE`.
3. **Autenticación Forge -> Relay:** Cada llamada saliente de Forge se firma con **HMAC-SHA256** (`X-ADesk-Timestamp`, `X-ADesk-Nonce`, `X-ADesk-Signature`, `X-ADesk-Site-Id`, `X-ADesk-Actor`), ventana de reloj de ±300 s y bloqueo anti-replay en D1 (`used_nonces`).
4. **Credenciales hasheadas:** El relay almacena exclusivamente `SHA-256` de códigos de emparejamiento (`pairing_codes.code_hash`) y tokens de nodo (`nodes.token_hash`), comparados en tiempo constante.
5. **Compuertas HITL y guardrails:** Comandos destructivos (`rm -rf /`, `sudo`, `mkfs`, `dd if=`, encadenamiento shell) se bloquean con `403 ACTION_BLOCKED`; acciones mutantes exigen `approved: true` y un `approval_id` aprobado desde Jira/Forge.

## 3. Identidad Visual y UI

- Activos vectoriales en `docs/brand/` (`adesk-mark.svg`, `adesk-logo.svg`, `favicon.svg` adaptable a modo oscuro).
- Custom UI en `apps/forge/static/desk-ui/` construida con tokens DTCG en tres niveles (`OKLCH` + `color-mix()`), propiedades lógicas CSS, tipografía tabular en telemetría y estados explícitos de carga, vacío y error.
