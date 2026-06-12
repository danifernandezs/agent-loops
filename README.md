# Agent Loops

Sistema de orquestación de agentes de código que descompone tareas automáticamente vía LLM, las asigna a agentes especializados ejecutando en contenedores Docker aislados, y trackea el progreso en un kanban board con SQLite. Diseñado para un VPS (4 cores, 8GB RAM, max 3 containers paralelos).

## Cómo funciona

```
                         ┌─────────────────────────────────────────┐
                         │           Orchestrator (Node.js)         │
                         │                                         │
  Tarea JSON ──────────► │  queue-watcher ──► board (SQLite)       │
  en queue/              │       │                                │
                         │       ▼                                │
                         │  dispatcher (cada 30s)                 │
                         │    ├── reclaimStale (heartbeat timeout) │
                         │    ├── auto-decompose (LLM → subtasks)  │
                         │    ├── promoteReady (deps satisfechas)  │
                         │    ├── claimNextReady → spawn container │
                         │    ├── collectResults → commit & push   │
                         │    ├── render BOARD.md                  │
                         │    └── checkRootCompletion              │
                         │             │ dockerode                  │
                         │    ┌────────┼────────┐                  │
                         │    ▼        ▼        ▼                  │
                         │ ┌──────┐┌──────┐┌──────┐               │
                         │ │backend││ qa   ││devops│  ...          │
                         │ │iteratr││iteratr││iteratr│              │
                         │ └──┬───┘└──┬───┘└──┬───┘              │
                         │    └───────┴───────┘                    │
                         │         results + BOARD.md               │
                         └─────────────────────────────────────────┘
```

### Flujo de una tarea

1. Dejas un JSON en `queue/` (o usas la API HTTP)
2. El queue-watcher lo detecta y crea la tarea en SQLite (estado: `triage`)
3. El dispatcher descompone la tarea en subtasks vía LLM (LiteLLM)
4. Cada subtask pasa por: `todo` → `ready` → `running` → `done`
5. Se lanza un container Docker por tarea con el agente asignado
6. El agente trabaja en un git worktree aislado
7. Al completar, se hace commit + push al remote
8. El dispatcher consolida resultados en la tarea raíz
9. Todo el progreso se refleja en `BOARD.md` (autogenerado)

## Agentes disponibles

| Agente | Rol | Modelo | Descripción |
|--------|-----|--------|-------------|
| `backend` | Maker | Maker model | APIs, bases de datos, lógica servidor |
| `frontend` | Maker | Maker model | Componentes UI, estado, estilos |
| `devops` | Maker | Maker model | Docker, CI/CD, infraestructura |
| `sre` | Maker | Maker model | Monitorización, alertas, observabilidad |
| `qa` | Checker | Checker model | Tests, validación, verificación |
| `security` | Checker | Checker model | Auditorías, vulnerabilidades, compliance |

Los **Makers** trabajan en paralelo. Los **Checkers** esperan a que los Makers terminen.

## Stack

| Componente | Tecnología |
|------------|------------|
| Orquestador | Node.js 22 (ESM) |
| Kanban board | SQLite (better-sqlite3, WAL mode) |
| Contenedores | Docker via dockerode |
| Runtime de agente | iteratr (Go) + opencode CLI |
| LLM | Cualquier proveedor via LiteLLM proxy |
| API | Node.js http built-in |

## Requisitos

- Docker Engine 24+ y Docker Compose v2
- LiteLLM proxy ejecutándose (o cualquier endpoint compatible con OpenAI chat/completions)
- Acceso a los modelos que configures (Claude, GPT, Llama, etc.)

## Inicio rápido

```bash
git clone <repo-url> && cd agent-loops

# 1. Configurar
cp .env.example .env
# Editar .env con tu endpoint LLM y API key

# 2. Construir la imagen del agente
docker build -f Dockerfile.agent -t iteratr-agent:latest .

# 3. Levantar el orquestador
docker compose up -d

# 4. Encolar una tarea
cp queue/01-example-registration.json queue/my-task.json

# 5. Ver el estado
docker exec agent-loops-orchestrator cat /opt/agent-loops/data/BOARD.md
```

## Configuración

Toda la configuración va en `.env` (ver `.env.example`):

### LLM

| Variable | Default | Descripción |
|----------|---------|-------------|
| `LLM_BASE_URL` | `http://host.docker.internal:4000` | Endpoint de LiteLLM |
| `LLM_API_KEY` | — | API key para el proxy |
| `LLM_PROVIDER` | `openai` | Provider (openai, anthropic, etc.) |

### Modelos por rol

| Variable | Default | Descripción |
|----------|---------|-------------|
| `MAKER_MODEL` | `claude-sonnet-4-20250514` | Modelo para agentes makers |
| `MAKER_MAX_TOKENS` | `16384` | Max tokens respuesta makers |
| `MAKER_TEMPERATURE` | `0.4` | Temperatura makers |
| `CHECKER_MODEL` | `claude-3-5-haiku-latest` | Modelo para agentes checkers |
| `CHECKER_MAX_TOKENS` | `8192` | Max tokens respuesta checkers |
| `CHECKER_TEMPERATURE` | `0.2` | Temperatura checkers |
| `DECOMPOSER_MODEL` | `claude-3-5-haiku-latest` | Modelo para descomposición |
| `DECOMPOSER_MAX_TOKENS` | `2048` | Max tokens descomposición |
| `DECOMPOSER_TEMPERATURE` | `0.3` | Temperatura descomposición |

### Operación

| Variable | Default | Descripción |
|----------|---------|-------------|
| `MAX_PARALLEL_CONTAINERS` | `3` | Containers simultáneos |
| `DISPATCH_INTERVAL_MS` | `30000` | Intervalo del dispatcher |
| `STALE_TIMEOUT_MINUTES` | `60` | Timeout heartbeat (marca como stale) |
| `CONTAINER_TIMEOUT_MS` | `1800000` | Timeout container (30 min) |
| `SHUTDOWN_TIMEOUT_MS` | `300000` | Espera al shutdown graceful |
| `CHECKER_ROLES` | `qa,security` | Roles que usan el checker model |

## Formato de tareas

### Auto-decompose (el LLM la divide en subtasks)

```json
{
  "title": "Add user registration endpoint",
  "body": "Create POST /api/users/register with email, password, JWT token response",
  "repo_url": "https://github.com/org/api-service.git",
  "repo_branch": "main",
  "auto_decompose": true
}
```

### Pre-decomposed (tú defines las subtasks)

```json
{
  "title": "Add health check + deploy config",
  "repo_url": "https://github.com/org/api-service.git",
  "tasks": [
    {
      "title": "Add /health endpoint",
      "body": "GET /health returns { status: 'ok', timestamp }",
      "assignee": "backend",
      "priority": 0,
      "depends_on": []
    },
    {
      "title": "Write tests for health endpoint",
      "body": "Unit and integration tests",
      "assignee": "qa",
      "priority": 1,
      "depends_on": ["Add /health endpoint"]
    }
  ]
}
```

## API HTTP

El orquestador expone una API en el puerto 3000:

```
GET    /api/boards                     Boards con stats
GET    /api/tasks?status=ready         Listar tareas (filtros: status, assignee, tenant)
GET    /api/tasks/:id                  Detalle con parents, children, runs, comments
POST   /api/tasks                      Crear tarea (JSON body)
POST   /api/tasks/:id/decompose        Descomponer manualmente (debe estar en triage)
POST   /api/tasks/:id/unblock          Desbloquear tarea bloqueada
POST   /api/tasks/:id/archive          Archivar tarea
```

### Ejemplo: crear tarea vía API

```bash
curl -X POST http://localhost:3000/api/tasks \
  -H 'Content-Type: application/json' \
  -d '{
    "title": "Fix login bug",
    "body": "Users getting 500 on POST /login when email is empty",
    "repo_url": "https://github.com/org/api-service.git",
    "assignee": "backend",
    "priority": 0
  }'
```

## Estructura del proyecto

```
agent-loops/
├── orchestrator/
│   ├── src/
│   │   ├── main.js              Entry point
│   │   ├── api.js               HTTP API (7 endpoints)
│   │   ├── dispatcher.js        Loop principal (30s tick)
│   │   ├── decomposer.js        Descomposición vía LLM
│   │   ├── docker-runner.js     Dockerode: spawn, monitor, cleanup
│   │   ├── git-manager.js       Bare clone + worktree por tarea
│   │   ├── board.js             SQLite kanban (schema, CRUD, eventos)
│   │   ├── spec-generator.js    Genera spec.md con worker context
│   │   ├── status-renderer.js   Genera BOARD.md (atomic write)
│   │   ├── llm.js               Config LLM + callLLM genérico
│   │   ├── notifier.js          Webhooks a callback_url
│   │   └── queue-watcher.js     fs.watch sobre queue/
│   └── test/                    Tests (board + status-renderer: 52 tests)
├── agents/
│   ├── profiles/                6 perfiles de agente (.md)
│   ├── hooks/                   6 configs de hooks (.yml)
│   └── templates/               6 templates iteratr
├── queue/                       Tareas de entrada (JSON)
├── docs/                        Specs + investigación
├── docker-compose.yml
├── Dockerfile.agent             iteratr + opencode en Alpine
├── Dockerfile.orchestrator      Node.js 22 + git en Alpine
└── .env.example
```

## Kanban board

Estados de una tarea:

```
triage ──► todo ──► ready ──► running ──► done
                                  │
                                  ├──► blocked (necesita intervención)
                                  └──► gave_up (max retries excedido)
```

- `triage` → Pendiente de descomposición
- `todo` → Subtask creada, esperando que se cumplan dependencias
- `ready` → Todas las dependencias listas, esperando slot de container
- `running` → Container en ejecución
- `done` → Completada con éxito
- `blocked` → Requiere intervención manual (OOM, merge conflict, etc.)
- `gave_up` → Excedió el máximo de reintentos
- `archived` → Archivada manualmente

## Recursos por container

| Recurso | Límite |
|---------|--------|
| Memoria | 1.5 GB |
| CPU | 1 core |
| Logs | 10 MB x 3 ficheros rotados |
| Timeout | 30 minutos |

## Notificaciones

Si una tarea tiene `callback_url`, el sistema envía un POST con:

```json
{
  "event": "task_completed",
  "task_id": "t_abc123",
  "title": "Build API endpoint",
  "status": "done",
  "timestamp": "2025-01-15T14:32:00.000Z"
}
```

Eventos: `task_completed`, `task_failed`, `task_blocked`, `root_completed`

## Desarrollo

```bash
cd orchestrator
npm install
npm test                # 52 tests (board + status-renderer)
node src/main.js        # Ejecutar sin Docker (necesita git + SQLite)
```

## Documentación

- [`docs/SPEC.md`](docs/SPEC.md) — Spec principal de arquitectura
- [`docs/SPEC-board.md`](docs/SPEC-board.md) — Schema SQLite + board API
- [`docs/SPEC-dispatcher.md`](docs/SPEC-dispatcher.md) — Loop del dispatcher
- [`docs/SPEC-decomposer.md`](docs/SPEC-decomposer.md) — Motor de descomposición
- [`docs/SPEC-agents.md`](docs/SPEC-agents.md) — Perfiles, hooks y templates
- [`docs/SPEC-docker-runner.md`](docs/SPEC-docker-runner.md) — Spawning de containers
- [`docs/SPEC-git-manager.md`](docs/SPEC-git-manager.md) — Git worktrees
- [`docs/SPEC-status-renderer.md`](docs/SPEC-status-renderer.md) — BOARD.md
- [`docs/RESEARCH.md`](docs/RESEARCH.md) — Fuentes y decisiones de diseño
- [`docs/PHASES.md`](docs/PHASES.md) — Fases de desarrollo
- [`docs/PENDING-TESTS.md`](docs/PENDING-TESTS.md) — Tests pendientes (~93)

## License

This work is licensed under the [Creative Commons Attribution-ShareAlike 4.0 International License](http://creativecommons.org/licenses/by-sa/4.0/).

Please read the [LICENSE](LICENSE.txt) file for more details.
