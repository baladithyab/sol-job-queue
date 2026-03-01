# Sol Job Queue — On-Chain Job Queue for Solana

> A production-grade, on-chain job queue built with Anchor — translating the familiar
> Web2 pattern of background task processing (Redis/BullMQ/SQS) into Solana's
> account-based execution model.

[![Built with Anchor](https://img.shields.io/badge/Anchor-0.30.1-blue)](https://www.anchor-lang.com/)
[![Solana](https://img.shields.io/badge/Solana-1.18-purple)](https://solana.com)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

---

## Table of Contents

- [Overview](#overview)
- [Web2 Job Queue Architecture](#web2-job-queue-architecture)
- [How It Works on Solana](#how-it-works-on-solana)
- [Job Lifecycle State Machine](#job-lifecycle-state-machine)
- [Architecture & Account Model](#architecture--account-model)
- [Design Tradeoffs: Web2 vs Solana](#design-tradeoffs-web2-vs-solana)
- [Getting Started](#getting-started)
- [Building](#building)
- [Testing](#testing)
- [CLI Usage](#cli-usage)
- [React Dashboard](#react-dashboard)
- [Devnet Deployment](#devnet-deployment)
- [Program Instructions](#program-instructions)
- [Error Codes](#error-codes)
- [Security Considerations](#security-considerations)
- [Future Work](#future-work)

---

## Overview

Job queues are a foundational pattern in backend systems. Services like **Redis + BullMQ**,
**Amazon SQS**, **RabbitMQ**, and **Celery** power everything from email sending to video
encoding to payment processing. They all share the same core abstraction:

1. A **producer** submits work items (jobs) to a queue
2. **Workers** (consumers) claim jobs, process them, and report results
3. The system handles **retries**, **timeouts**, **prioritization**, and **dead-letter queues**

This project rebuilds that abstraction entirely on-chain using Solana's account model and
the Anchor framework. Every state transition — submission, claim, completion, failure,
expiry — is a verifiable, permissionless transaction.

### Why On-Chain?

| Property | Web2 Queue | On-Chain Queue |
|----------|-----------|----------------|
| **Trust** | Centralized operator | Trustless, verifiable |
| **Censorship** | Operator can drop jobs | Permissionless submission |
| **Auditability** | Internal logs | Public transaction history |
| **Payment** | Separate billing | Atomic fee-on-submit |
| **Availability** | Single point of failure | Network-level redundancy |

---

## Web2 Job Queue Architecture

A typical Web2 job queue (e.g., BullMQ on Redis) works like this:

```
┌──────────┐     enqueue      ┌───────────┐     dequeue     ┌──────────┐
│ Producer  │ ───────────────► │   Queue   │ ──────────────► │  Worker  │
│ (API)     │                  │  (Redis)  │                 │ (Node.js)│
└──────────┘                  └───────────┘                 └──────────┘
                                    │                             │
                              ┌─────┴─────┐               ┌──────┴──────┐
                              │ Pending   │               │ Processing  │
                              │ Active    │               │ Completed   │
                              │ Delayed   │               │ Failed      │
                              │ Completed │               └─────────────┘
                              │ Failed    │
                              └───────────┘
```

**Key components:**
- **Queue backend** (Redis, SQS, PostgreSQL): Stores job state, enforces ordering
- **Producer**: Any service that creates jobs (HTTP handlers, cron schedulers)
- **Consumer/Worker**: Long-running process that polls for work, executes it
- **Retry logic**: Exponential backoff, configurable max attempts
- **Visibility timeout**: If a worker crashes, the job becomes available again
- **Dead letter queue**: Permanently failed jobs stored for human review

**Typical flow (BullMQ):**
```typescript
// Producer
const queue = new Queue('video-processing');
await queue.add('transcode', { videoId: '123', format: 'mp4' });

// Worker
const worker = new Worker('video-processing', async (job) => {
  await transcode(job.data.videoId, job.data.format);
});
```

---

## How It Works on Solana

On Solana, there is no "database" or "message broker." Instead, we use:

### Account Model
- **JobQueue PDA**: Stores queue configuration (max concurrency, timeout, fees)
- **Job PDA**: Each job is a separate account with its own state
- **Seeds**: `[b"job_queue", authority]` for queues, `[b"job", queue, job_index]` for jobs

### State Transitions as Instructions
Every state change is a signed transaction:
- `submit_job` → creates a Job account in `Pending` state
- `claim_job` → transitions to `Processing`, sets processor pubkey
- `complete_job` → transitions to `Completed`
- `fail_job` → transitions to `Failed` (or back to `Pending` if retries remain)
- `expire_stale_jobs` → permissionless timeout recovery

### Fee Collection
Instead of a separate billing system, the submission fee is transferred atomically
in the same transaction that creates the job. The fee goes directly to the queue
authority's wallet via a CPI to the System Program.

### Rent & Account Lifecycle
Job accounts cost rent (~0.002 SOL for rent-exemption). After completion/failure,
the job creator can close the account via `close_completed_job` to reclaim rent.
This is analogous to cleaning up completed jobs from Redis.

---

## Job Lifecycle State Machine

```mermaid
stateDiagram-v2
    [*] --> Pending : submit_job
    Pending --> Processing : claim_job
    Processing --> Completed : complete_job
    Processing --> Pending : fail_job (retries left)
    Processing --> Failed : fail_job (no retries)
    Processing --> Pending : expire_stale_jobs (timeout)
    Completed --> [*] : close_completed_job
    Failed --> [*] : close_completed_job
```

### State Descriptions

| State | Description | Who Can Transition |
|-------|------------|-------------------|
| **Pending** | Job awaiting a processor | Any processor (via `claim_job`) |
| **Processing** | Claimed by a processor, work in progress | The assigned processor only |
| **Completed** | Successfully processed | Creator (close to reclaim rent) |
| **Failed** | Permanently failed (max retries exceeded) | Creator (close to reclaim rent) |

---

## Architecture & Account Model

### PDA Derivation

```
JobQueue PDA:
  seeds = ["job_queue", authority_pubkey]
  → One queue per authority wallet

Job PDA:
  seeds = ["job", queue_pubkey, job_index_le_bytes]
  → Sequential, deterministic job addresses
```

### Account Sizes

| Account | Size (bytes) | Rent (SOL) |
|---------|-------------|------------|
| JobQueue | 76 | ~0.00114 |
| Job | 173 | ~0.00197 |

### Data Layout

```
JobQueue (76 bytes):
┌──────────────────┬────────┐
│ discriminator     │ 8      │
│ authority         │ 32     │
│ total_jobs        │ 8      │
│ active_jobs       │ 8      │
│ max_concurrent    │ 2      │
│ processing_timeout│ 8      │
│ submission_fee    │ 8      │
│ paused            │ 1      │
│ bump              │ 1      │
└──────────────────┴────────┘

Job (173 bytes):
┌──────────────────┬────────┐
│ discriminator     │ 8      │
│ queue             │ 32     │
│ creator           │ 32     │
│ processor         │ 32     │
│ payload_hash      │ 32     │
│ status            │ 1      │
│ priority          │ 1      │
│ retries           │ 1      │
│ max_retries       │ 1      │
│ created_at        │ 8      │
│ claimed_at        │ 8      │
│ completed_at      │ 8      │
│ job_index         │ 8      │
│ bump              │ 1      │
└──────────────────┴────────┘
```

---

## Design Tradeoffs: Web2 vs Solana

### 1. Rent Costs vs Free Storage

**Web2**: Redis memory is "free" from the application's perspective (paid via infra bills).
Jobs can accumulate indefinitely.

**Solana**: Every job account costs ~0.002 SOL in rent. This creates natural economic
pressure to close completed jobs, acting as a built-in garbage collection mechanism.
The `close_completed_job` instruction returns rent to the creator.

**Design decision**: We made closing explicit rather than automatic. This preserves
the completed job data on-chain until the creator decides they no longer need it.

### 2. Compute Budget vs Unlimited Processing

**Web2**: Workers can run for minutes/hours processing a single job.

**Solana**: Each transaction has a 200k compute unit budget (1.4M max with request).
The on-chain program only manages **state transitions** — the actual "work" happens
off-chain. The `payload_hash` field links to off-chain data (IPFS, Arweave, or a
traditional API).

**Design decision**: The program is a coordination layer, not an execution engine.
Think of it as the "control plane" while off-chain workers are the "data plane."

### 3. Clock Precision vs Millisecond Timestamps

**Web2**: `Date.now()` gives millisecond precision. Timeout checks are exact.

**Solana**: `Clock::get()` returns the slot leader's timestamp, which can drift
by several seconds. Timeout precision is ~1-2 seconds at best.

**Design decision**: We use generous timeout values (minimum 1 second) and
document that timeout enforcement has ~slot-time granularity.

### 4. Sequential Index vs UUID

**Web2**: Jobs typically get UUIDs or auto-incrementing database IDs.

**Solana**: We use a sequential `job_index` (u64) stored in the queue account.
This serves as both an identifier and PDA seed, making job addresses deterministic
and enumerable. The tradeoff is that submission is serialized per queue (each
submit must read-then-write the counter), but this matches Solana's per-account
write lock behavior anyway.

### 5. Priority Queue vs FIFO

**Web2**: BullMQ supports priority queues natively with sorted sets.

**Solana**: On-chain sorting is expensive. We store a `priority` field on each job
but leave priority-based selection to off-chain workers. The client can filter and
sort jobs by priority before deciding which to claim. This is a deliberate tradeoff:
O(1) on-chain operations at the cost of off-chain complexity.

### 6. Atomic Fee Payment vs Invoicing

**Web2**: Job billing is typically a separate system (Stripe, usage tracking).

**Solana**: The submission fee is paid atomically in the same transaction via a
CPI transfer. If the fee transfer fails, the job isn't created. No invoices,
no payment reconciliation, no chargebacks.

---

## Getting Started

### Prerequisites

- [Rust](https://rustup.rs/) (1.75+)
- [Solana CLI](https://docs.solana.com/cli/install-solana-cli-tools) (1.18+)
- [Anchor](https://www.anchor-lang.com/docs/installation) (0.30.1)
- [Node.js](https://nodejs.org/) (18+)
- [Yarn](https://yarnpkg.com/)

### Setup

```bash
# Clone the repo
git clone https://github.com/codeseys/sol-job-queue.git
cd sol-job-queue

# Install JS dependencies
yarn install

# Configure Solana for localnet
solana config set --url localhost

# Generate a keypair (if you don't have one)
solana-keygen new --no-bip39-passphrase
```

---

## Building

```bash
# Build the Solana program
anchor build

# The compiled program will be at:
# target/deploy/sol_job_queue.so

# The IDL (interface definition) will be at:
# target/idl/sol_job_queue.json
```

If you encounter the `blake3` edition2024 error, ensure your Cargo.lock pins
`blake3` to `1.5.5`:

```bash
cargo update blake3@1.8.3 --precise 1.5.5
```

---

## Testing

```bash
# Run all tests (starts a local validator automatically)
anchor test

# Run specific test
anchor test -- --grep "Creates a job queue"

# Run with verbose logging
RUST_LOG=sol_job_queue=debug anchor test
```

### Test Coverage

The test suite includes 28 tests covering:

| Category | Tests |
|----------|-------|
| Queue creation | Valid creation, invalid timeout, invalid max jobs |
| Job submission | Normal submit, fee payment, sequential indexing |
| Claim | Normal claim, double-claim rejection, multi-processor |
| Complete | Normal complete, wrong processor, non-processing job |
| Fail | Retry reset, permanent failure, wrong processor |
| Expire | Pre-timeout rejection, non-processing rejection, stale expiry |
| Close | Completed job, failed job, non-creator rejection, pending rejection |
| Update | Config update, non-authority rejection |
| Pause | Submit rejection, claim rejection, unpause + resume |
| Queue full | Max concurrent enforcement |
| Fee verification | Atomic fee transfer to authority |

---

## CLI Usage

```bash
cd cli
npm install
npm run build

# Create a queue
npx ts-node src/index.ts create-queue \
  --max-concurrent 10 \
  --timeout 300 \
  --fee 1000000

# Submit a job
npx ts-node src/index.ts submit-job \
  --queue <QUEUE_ADDRESS> \
  --payload "0x$(echo -n 'process video 123' | sha256sum | cut -d' ' -f1)" \
  --max-retries 3 \
  --priority 5

# Claim a job
npx ts-node src/index.ts claim-job --job <JOB_ADDRESS> --queue <QUEUE_ADDRESS>

# Complete a job
npx ts-node src/index.ts complete-job --job <JOB_ADDRESS> --queue <QUEUE_ADDRESS>

# View queue status
npx ts-node src/index.ts queue-status --queue <QUEUE_ADDRESS>

# List all jobs
npx ts-node src/index.ts list-jobs --queue <QUEUE_ADDRESS>
```

---

## React Dashboard

A simple React + Vite dashboard with Solana wallet adapter integration.

```bash
cd app
npm install
npm run dev
```

Features:
- 🔌 Wallet connection (Phantom, Solflare, etc.)
- 📊 Queue status overview (total jobs, active jobs, config)
- 📋 Job list with status filtering
- ✍️ Submit new jobs
- ⚡ Claim and complete jobs directly from the UI

---

## Devnet Deployment

```bash
# Switch to devnet
solana config set --url devnet

# Airdrop SOL for deployment
solana airdrop 5

# Update Anchor.toml
# Change [provider] cluster = "devnet"

# Deploy
anchor deploy

# Verify the program
solana program show <PROGRAM_ID>
```

### Devnet Program ID

```
CpdeyQWY8ZeAdXyCz5gyicSP12oFL8w8wfxQRAVvejS2
```

> **Note**: Deploy to devnet after building and passing all tests locally.

---

## Program Instructions

### `create_queue`
Initialize a new job queue PDA.

| Parameter | Type | Description |
|-----------|------|-------------|
| max_concurrent_jobs | u16 | Max active jobs (Pending + Processing) |
| processing_timeout_sec | i64 | Seconds before a Processing job can be expired |
| submission_fee_lamports | u64 | Fee charged per job submission |

### `submit_job`
Create a new job in the queue.

| Parameter | Type | Description |
|-----------|------|-------------|
| payload_hash | [u8; 32] | Hash of the off-chain job payload |
| max_retries | u8 | Max retry attempts before permanent failure |
| priority | u8 | Priority level (higher = more urgent) |

### `claim_job`
Claim a pending job for processing.

### `complete_job`
Mark a claimed job as successfully completed.

### `fail_job`
Mark a claimed job as failed. Resets to Pending if retries remain.

### `expire_stale_jobs`
Permissionlessly expire a job that has exceeded the processing timeout.

### `close_completed_job`
Close a Completed/Failed job account and reclaim rent.

### `update_queue`
Update queue configuration (authority only).

| Parameter | Type | Description |
|-----------|------|-------------|
| new_max_concurrent | Option\<u16\> | New max concurrent jobs |
| new_timeout | Option\<i64\> | New processing timeout |
| new_fee | Option\<u64\> | New submission fee |
| paused | Option\<bool\> | Pause/unpause the queue |

---

## Error Codes

| Code | Name | Description |
|------|------|-------------|
| 6000 | QueuePaused | Queue is paused, no submissions or claims |
| 6001 | QueueFull | Active jobs at max concurrent limit |
| 6002 | NotJobProcessor | Caller is not the assigned processor |
| 6003 | JobNotPending | Job must be in Pending status |
| 6004 | JobNotProcessing | Job must be in Processing status |
| 6005 | JobNotExpired | Job has not exceeded processing timeout |
| 6006 | JobNotCompleted | Job must be Completed or Failed to close |
| 6007 | Unauthorized | Caller is not the queue authority |
| 6008 | InvalidRetries | Invalid retry configuration |
| 6009 | InvalidTimeout | Timeout must be > 0 |
| 6010 | InvalidMaxJobs | Max concurrent jobs must be > 0 |

---

## Security Considerations

1. **Access Control**: Only the assigned processor can complete/fail a job. Only the
   queue authority can update configuration. Only the job creator can close the account.

2. **Fee Atomicity**: Submission fees are transferred via CPI in the same transaction.
   If the transfer fails, the entire transaction reverts.

3. **Permissionless Expiry**: Anyone can call `expire_stale_jobs` — this is by design.
   It prevents a crashed worker from permanently blocking a job. The timeout check
   uses the on-chain clock.

4. **PDA Security**: Queue and job addresses are deterministically derived from seeds,
   preventing address collision attacks.

5. **Rent Reclaim**: Only the original job creator can close the account, preventing
   griefing attacks where someone else reclaims your rent.

---

## Future Work

- [ ] **CPI Integration**: Allow other programs to submit/claim jobs programmatically
- [ ] **Priority Sorting**: On-chain priority queue using a sorted linked list
- [ ] **Batch Operations**: Claim/complete multiple jobs in a single transaction
- [ ] **Webhook Notifications**: Off-chain indexer with webhook delivery
- [ ] **Token Payment**: Support SPL token fees (not just SOL)
- [ ] **Job Dependencies**: DAG-based job scheduling (job B waits for job A)
- [ ] **Worker Staking**: Require processors to stake tokens as a quality guarantee
- [ ] **Governance**: DAO-controlled queue parameters

---

## License

MIT

---

*Built for the Superteam "Rebuild Backend as On-Chain Rust Program" bounty.*
