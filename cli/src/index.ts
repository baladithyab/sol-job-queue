import { Command } from "commander";
import * as anchor from "@coral-xyz/anchor";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  LAMPORTS_PER_SOL,
  clusterApiUrl,
} from "@solana/web3.js";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import chalk from "chalk";

// ---------------------------------------------------------------------------
// IDL type (loaded dynamically)
// ---------------------------------------------------------------------------
let IDL: any;
const PROGRAM_ID = new PublicKey("CpdeyQWY8ZeAdXyCz5gyicSP12oFL8w8wfxQRAVvejS2");

function loadIdl(): any {
  const idlPath = path.resolve(__dirname, "../../target/idl/sol_job_queue.json");
  if (!fs.existsSync(idlPath)) {
    console.error(chalk.red("IDL not found. Run `anchor build` first."));
    process.exit(1);
  }
  return JSON.parse(fs.readFileSync(idlPath, "utf-8"));
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function loadKeypair(keypairPath?: string): Keypair {
  const kpPath =
    keypairPath || path.join(os.homedir(), ".config", "solana", "id.json");
  if (!fs.existsSync(kpPath)) {
    console.error(chalk.red(`Keypair not found at ${kpPath}`));
    process.exit(1);
  }
  const raw = JSON.parse(fs.readFileSync(kpPath, "utf-8"));
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

function getProvider(cluster: string, keypair: Keypair): anchor.AnchorProvider {
  let url: string;
  if (cluster === "localnet") {
    url = "http://127.0.0.1:8899";
  } else if (cluster === "devnet" || cluster === "testnet" || cluster === "mainnet-beta") {
    url = clusterApiUrl(cluster as any);
  } else {
    url = cluster; // custom RPC URL
  }
  const connection = new Connection(url, "confirmed");
  const wallet = new anchor.Wallet(keypair);
  return new anchor.AnchorProvider(connection, wallet, {
    commitment: "confirmed",
  });
}

function getProgram(provider: anchor.AnchorProvider): anchor.Program {
  IDL = IDL || loadIdl();
  return new anchor.Program(IDL, PROGRAM_ID, provider);
}

function getQueuePDA(authority: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("job_queue"), authority.toBuffer()],
    PROGRAM_ID
  );
}

function getJobPDA(
  queue: PublicKey,
  jobIndex: number | anchor.BN
): [PublicKey, number] {
  const idx = new anchor.BN(jobIndex);
  return PublicKey.findProgramAddressSync(
    [Buffer.from("job"), queue.toBuffer(), idx.toArrayLike(Buffer, "le", 8)],
    PROGRAM_ID
  );
}

const STATUS_LABELS: Record<string, string> = {
  pending: "⏳ Pending",
  processing: "⚙️  Processing",
  completed: "✅ Completed",
  failed: "❌ Failed",
};

function formatStatus(status: any): string {
  const key = Object.keys(status)[0];
  return STATUS_LABELS[key] || key;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const program = new Command();
program
  .name("sol-job-queue")
  .description("CLI for the Sol Job Queue on-chain program")
  .version("0.1.0")
  .option("-c, --cluster <cluster>", "Solana cluster", "localnet")
  .option("-k, --keypair <path>", "Path to keypair JSON");

// ---- create-queue ----
program
  .command("create-queue")
  .description("Create a new job queue")
  .requiredOption("--max-concurrent <n>", "Max concurrent jobs", parseInt)
  .requiredOption("--timeout <seconds>", "Processing timeout in seconds", parseInt)
  .requiredOption("--fee <lamports>", "Submission fee in lamports", parseInt)
  .action(async (opts) => {
    const parentOpts = program.opts();
    const keypair = loadKeypair(parentOpts.keypair);
    const provider = getProvider(parentOpts.cluster, keypair);
    const prog = getProgram(provider);
    const [queuePDA] = getQueuePDA(keypair.publicKey);

    console.log(chalk.cyan("Creating queue..."));
    console.log(`  Authority: ${keypair.publicKey.toString()}`);
    console.log(`  Queue PDA: ${queuePDA.toString()}`);

    const tx = await prog.methods
      .createQueue(
        opts.maxConcurrent,
        new anchor.BN(opts.timeout),
        new anchor.BN(opts.fee)
      )
      .accounts({
        queue: queuePDA,
        authority: keypair.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    console.log(chalk.green(`\n✅ Queue created!`));
    console.log(`  TX: ${tx}`);
    console.log(`  Queue: ${queuePDA.toString()}`);
  });

// ---- submit-job ----
program
  .command("submit-job")
  .description("Submit a new job to a queue")
  .requiredOption("--queue <address>", "Queue PDA address")
  .requiredOption("--payload <hex>", "32-byte payload hash (hex)")
  .option("--max-retries <n>", "Max retries", parseInt, 3)
  .option("--priority <n>", "Priority (0-255)", parseInt, 0)
  .action(async (opts) => {
    const parentOpts = program.opts();
    const keypair = loadKeypair(parentOpts.keypair);
    const provider = getProvider(parentOpts.cluster, keypair);
    const prog = getProgram(provider);
    const queueKey = new PublicKey(opts.queue);

    // Fetch queue to get current total_jobs for PDA derivation
    const queueAcct = await prog.account.jobQueue.fetch(queueKey);
    const jobIndex = queueAcct.totalJobs.toNumber();
    const [jobPDA] = getJobPDA(queueKey, jobIndex);

    // Parse payload hash
    let payloadHash: number[];
    const hex = opts.payload.replace(/^0x/, "");
    if (hex.length === 64) {
      payloadHash = Array.from(Buffer.from(hex, "hex"));
    } else {
      console.error(chalk.red("Payload must be 32 bytes (64 hex chars)"));
      process.exit(1);
    }

    console.log(chalk.cyan("Submitting job..."));
    const tx = await prog.methods
      .submitJob(payloadHash, opts.maxRetries, opts.priority)
      .accounts({
        queue: queueKey,
        job: jobPDA,
        queueAuthority: queueAcct.authority,
        creator: keypair.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    console.log(chalk.green(`\n✅ Job submitted!`));
    console.log(`  TX: ${tx}`);
    console.log(`  Job: ${jobPDA.toString()}`);
    console.log(`  Index: ${jobIndex}`);
  });

// ---- claim-job ----
program
  .command("claim-job")
  .description("Claim a pending job for processing")
  .requiredOption("--job <address>", "Job PDA address")
  .requiredOption("--queue <address>", "Queue PDA address")
  .action(async (opts) => {
    const parentOpts = program.opts();
    const keypair = loadKeypair(parentOpts.keypair);
    const provider = getProvider(parentOpts.cluster, keypair);
    const prog = getProgram(provider);

    const tx = await prog.methods
      .claimJob()
      .accounts({
        queue: new PublicKey(opts.queue),
        job: new PublicKey(opts.job),
        processor: keypair.publicKey,
      })
      .rpc();

    console.log(chalk.green(`\n✅ Job claimed!`));
    console.log(`  TX: ${tx}`);
  });

// ---- complete-job ----
program
  .command("complete-job")
  .description("Mark a claimed job as completed")
  .requiredOption("--job <address>", "Job PDA address")
  .requiredOption("--queue <address>", "Queue PDA address")
  .action(async (opts) => {
    const parentOpts = program.opts();
    const keypair = loadKeypair(parentOpts.keypair);
    const provider = getProvider(parentOpts.cluster, keypair);
    const prog = getProgram(provider);

    const tx = await prog.methods
      .completeJob()
      .accounts({
        queue: new PublicKey(opts.queue),
        job: new PublicKey(opts.job),
        processor: keypair.publicKey,
      })
      .rpc();

    console.log(chalk.green(`\n✅ Job completed!`));
    console.log(`  TX: ${tx}`);
  });

// ---- queue-status ----
program
  .command("queue-status")
  .description("Display queue status")
  .requiredOption("--queue <address>", "Queue PDA address")
  .action(async (opts) => {
    const parentOpts = program.opts();
    const keypair = loadKeypair(parentOpts.keypair);
    const provider = getProvider(parentOpts.cluster, keypair);
    const prog = getProgram(provider);
    const queueKey = new PublicKey(opts.queue);

    const q = await prog.account.jobQueue.fetch(queueKey);
    console.log(chalk.cyan("\n📊 Queue Status"));
    console.log(`  Address:        ${queueKey.toString()}`);
    console.log(`  Authority:      ${q.authority.toString()}`);
    console.log(`  Total Jobs:     ${q.totalJobs.toString()}`);
    console.log(`  Active Jobs:    ${q.activeJobs.toString()}`);
    console.log(`  Max Concurrent: ${q.maxConcurrentJobs}`);
    console.log(`  Timeout:        ${q.processingTimeout.toString()}s`);
    console.log(`  Fee:            ${q.submissionFee.toString()} lamports`);
    console.log(`  Paused:         ${q.paused ? chalk.red("YES") : chalk.green("NO")}`);
  });

// ---- list-jobs ----
program
  .command("list-jobs")
  .description("List all jobs in a queue")
  .requiredOption("--queue <address>", "Queue PDA address")
  .option("--status <status>", "Filter by status (pending/processing/completed/failed)")
  .action(async (opts) => {
    const parentOpts = program.opts();
    const keypair = loadKeypair(parentOpts.keypair);
    const provider = getProvider(parentOpts.cluster, keypair);
    const prog = getProgram(provider);
    const queueKey = new PublicKey(opts.queue);

    const q = await prog.account.jobQueue.fetch(queueKey);
    const totalJobs = q.totalJobs.toNumber();

    console.log(chalk.cyan(`\n📋 Jobs in queue (${totalJobs} total)\n`));

    for (let i = 0; i < totalJobs; i++) {
      const [jobPDA] = getJobPDA(queueKey, i);
      try {
        const job = await prog.account.job.fetch(jobPDA);
        const statusKey = Object.keys(job.status)[0];

        if (opts.status && statusKey !== opts.status) continue;

        console.log(
          `  #${job.jobIndex.toString().padStart(4)} | ${formatStatus(job.status).padEnd(16)} | ` +
            `Priority: ${job.priority} | Retries: ${job.retries}/${job.maxRetries} | ` +
            `${jobPDA.toString().slice(0, 12)}...`
        );
      } catch {
        // Job account was closed
        if (!opts.status) {
          console.log(`  #${String(i).padStart(4)} | 🗑️  Closed`);
        }
      }
    }
  });

program.parse();
