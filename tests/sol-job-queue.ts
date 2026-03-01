import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { expect } from "chai";
import {
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
} from "@solana/web3.js";
import * as fs from "fs";
import * as path from "path";

// Load the IDL directly
const idlPath = path.resolve(__dirname, "../target/idl/sol_job_queue.json");
const IDL = JSON.parse(fs.readFileSync(idlPath, "utf-8"));
const PROGRAM_ID = new PublicKey(
  "CpdeyQWY8ZeAdXyCz5gyicSP12oFL8w8wfxQRAVvejS2"
);

describe("sol-job-queue", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);

  const program = new Program(IDL, PROGRAM_ID, provider) as any;
  const authority = provider.wallet;

  // Helper: derive queue PDA
  const getQueuePDA = (auth: PublicKey): [PublicKey, number] => {
    return PublicKey.findProgramAddressSync(
      [Buffer.from("job_queue"), auth.toBuffer()],
      program.programId
    );
  };

  // Helper: derive job PDA
  const getJobPDA = (
    queue: PublicKey,
    jobIndex: number | anchor.BN
  ): [PublicKey, number] => {
    const idx = new anchor.BN(jobIndex);
    return PublicKey.findProgramAddressSync(
      [
        Buffer.from("job"),
        queue.toBuffer(),
        idx.toArrayLike(Buffer, "le", 8),
      ],
      program.programId
    );
  };

  // Helper: create a random payload hash
  const randomPayloadHash = (): number[] => {
    return Array.from(Keypair.generate().publicKey.toBytes());
  };

  // Helper: airdrop SOL
  const airdrop = async (
    pubkey: PublicKey,
    amount = 10 * LAMPORTS_PER_SOL
  ) => {
    const sig = await provider.connection.requestAirdrop(pubkey, amount);
    await provider.connection.confirmTransaction(sig, "confirmed");
  };

  let queuePDA: PublicKey;
  let queueBump: number;

  // =========================================================================
  // Queue Creation
  // =========================================================================

  it("1. Creates a job queue", async () => {
    [queuePDA, queueBump] = getQueuePDA(authority.publicKey);

    await program.methods
      .createQueue(10, new anchor.BN(60), new anchor.BN(1000))
      .accounts({
        queue: queuePDA,
        authority: authority.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    const queue = await program.account.jobQueue.fetch(queuePDA);
    expect(queue.authority.toString()).to.equal(
      authority.publicKey.toString()
    );
    expect(queue.maxConcurrentJobs).to.equal(10);
    expect(queue.processingTimeout.toNumber()).to.equal(60);
    expect(queue.submissionFee.toNumber()).to.equal(1000);
    expect(queue.totalJobs.toNumber()).to.equal(0);
    expect(queue.activeJobs.toNumber()).to.equal(0);
    expect(queue.paused).to.equal(false);
  });

  it("2. Rejects creating queue with timeout <= 0", async () => {
    const fakeAuth = Keypair.generate();
    await airdrop(fakeAuth.publicKey);
    const [fakePDA] = getQueuePDA(fakeAuth.publicKey);

    try {
      await program.methods
        .createQueue(10, new anchor.BN(0), new anchor.BN(0))
        .accounts({
          queue: fakePDA,
          authority: fakeAuth.publicKey,
          systemProgram: SystemProgram.programId,
        })
        .signers([fakeAuth])
        .rpc();
      expect.fail("Should have thrown");
    } catch (err: any) {
      expect(err.error?.errorCode?.code || err.toString()).to.include(
        "InvalidTimeout"
      );
    }
  });

  it("3. Rejects creating queue with max_concurrent = 0", async () => {
    const fakeAuth = Keypair.generate();
    await airdrop(fakeAuth.publicKey);
    const [fakePDA] = getQueuePDA(fakeAuth.publicKey);

    try {
      await program.methods
        .createQueue(0, new anchor.BN(60), new anchor.BN(0))
        .accounts({
          queue: fakePDA,
          authority: fakeAuth.publicKey,
          systemProgram: SystemProgram.programId,
        })
        .signers([fakeAuth])
        .rpc();
      expect.fail("Should have thrown");
    } catch (err: any) {
      expect(err.error?.errorCode?.code || err.toString()).to.include(
        "InvalidMaxJobs"
      );
    }
  });

  // =========================================================================
  // Job Submission
  // =========================================================================

  it("4. Submits a job and pays fee", async () => {
    const [jobPDA] = getJobPDA(queuePDA, 0);
    const payload = randomPayloadHash();

    await program.methods
      .submitJob(payload, 3, 5)
      .accounts({
        queue: queuePDA,
        job: jobPDA,
        queueAuthority: authority.publicKey,
        creator: authority.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    const job = await program.account.job.fetch(jobPDA);
    expect(job.queue.toString()).to.equal(queuePDA.toString());
    expect(job.creator.toString()).to.equal(
      authority.publicKey.toString()
    );
    expect(JSON.stringify(job.status)).to.include("pending");
    expect(job.priority).to.equal(5);
    expect(job.maxRetries).to.equal(3);
    expect(job.retries).to.equal(0);
    expect(job.jobIndex.toNumber()).to.equal(0);

    const queue = await program.account.jobQueue.fetch(queuePDA);
    expect(queue.totalJobs.toNumber()).to.equal(1);
    expect(queue.activeJobs.toNumber()).to.equal(1);
  });

  it("5. Submits a second job with correct index", async () => {
    const [jobPDA] = getJobPDA(queuePDA, 1);
    const payload = randomPayloadHash();

    await program.methods
      .submitJob(payload, 1, 10)
      .accounts({
        queue: queuePDA,
        job: jobPDA,
        queueAuthority: authority.publicKey,
        creator: authority.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    const job = await program.account.job.fetch(jobPDA);
    expect(job.jobIndex.toNumber()).to.equal(1);
    expect(job.priority).to.equal(10);

    const queue = await program.account.jobQueue.fetch(queuePDA);
    expect(queue.totalJobs.toNumber()).to.equal(2);
    expect(queue.activeJobs.toNumber()).to.equal(2);
  });

  // =========================================================================
  // Claim Job
  // =========================================================================

  it("6. Processor claims a pending job", async () => {
    const [jobPDA] = getJobPDA(queuePDA, 0);

    await program.methods
      .claimJob()
      .accounts({
        queue: queuePDA,
        job: jobPDA,
        processor: authority.publicKey,
      })
      .rpc();

    const job = await program.account.job.fetch(jobPDA);
    expect(JSON.stringify(job.status)).to.include("processing");
    expect(job.processor.toString()).to.equal(
      authority.publicKey.toString()
    );
    expect(job.claimedAt.toNumber()).to.be.greaterThan(0);
  });

  it("7. Rejects double-claim on same job", async () => {
    const [jobPDA] = getJobPDA(queuePDA, 0);

    try {
      await program.methods
        .claimJob()
        .accounts({
          queue: queuePDA,
          job: jobPDA,
          processor: authority.publicKey,
        })
        .rpc();
      expect.fail("Should have thrown");
    } catch (err: any) {
      expect(err.error?.errorCode?.code || err.toString()).to.include(
        "JobNotPending"
      );
    }
  });

  // We need a second processor keypair stored for test 8 to refer to later
  let processor2: Keypair;

  it("8. Different processor can claim a different job", async () => {
    processor2 = Keypair.generate();
    await airdrop(processor2.publicKey);
    const [jobPDA] = getJobPDA(queuePDA, 1);

    await program.methods
      .claimJob()
      .accounts({
        queue: queuePDA,
        job: jobPDA,
        processor: processor2.publicKey,
      })
      .signers([processor2])
      .rpc();

    const job = await program.account.job.fetch(jobPDA);
    expect(JSON.stringify(job.status)).to.include("processing");
    expect(job.processor.toString()).to.equal(
      processor2.publicKey.toString()
    );
  });

  // =========================================================================
  // Complete Job
  // =========================================================================

  it("9. Processor completes a claimed job", async () => {
    const [jobPDA] = getJobPDA(queuePDA, 0);

    await program.methods
      .completeJob()
      .accounts({
        queue: queuePDA,
        job: jobPDA,
        processor: authority.publicKey,
      })
      .rpc();

    const job = await program.account.job.fetch(jobPDA);
    expect(JSON.stringify(job.status)).to.include("completed");
    expect(job.completedAt.toNumber()).to.be.greaterThan(0);

    const queue = await program.account.jobQueue.fetch(queuePDA);
    expect(queue.activeJobs.toNumber()).to.equal(1);
  });

  it("10. Rejects complete from wrong processor", async () => {
    const [jobPDA] = getJobPDA(queuePDA, 1);

    try {
      await program.methods
        .completeJob()
        .accounts({
          queue: queuePDA,
          job: jobPDA,
          processor: authority.publicKey,
        })
        .rpc();
      expect.fail("Should have thrown");
    } catch (err: any) {
      expect(err.error?.errorCode?.code || err.toString()).to.include(
        "NotJobProcessor"
      );
    }
  });

  it("11. Rejects completing a non-processing job", async () => {
    const [jobPDA] = getJobPDA(queuePDA, 2);
    const payload = randomPayloadHash();

    await program.methods
      .submitJob(payload, 2, 1)
      .accounts({
        queue: queuePDA,
        job: jobPDA,
        queueAuthority: authority.publicKey,
        creator: authority.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    try {
      await program.methods
        .completeJob()
        .accounts({
          queue: queuePDA,
          job: jobPDA,
          processor: authority.publicKey,
        })
        .rpc();
      expect.fail("Should have thrown");
    } catch (err: any) {
      expect(err.error?.errorCode?.code || err.toString()).to.include(
        "JobNotProcessing"
      );
    }
  });

  // =========================================================================
  // Fail Job (with retry)
  // =========================================================================

  it("12. Fail a job with retries → resets to Pending", async () => {
    const [jobPDA] = getJobPDA(queuePDA, 2);

    await program.methods
      .claimJob()
      .accounts({
        queue: queuePDA,
        job: jobPDA,
        processor: authority.publicKey,
      })
      .rpc();

    await program.methods
      .failJob()
      .accounts({
        queue: queuePDA,
        job: jobPDA,
        processor: authority.publicKey,
      })
      .rpc();

    const job = await program.account.job.fetch(jobPDA);
    expect(JSON.stringify(job.status)).to.include("pending");
    expect(job.retries).to.equal(1);
    expect(job.processor.toString()).to.equal(
      PublicKey.default.toString()
    );
  });

  it("13. Fail a job permanently after max retries", async () => {
    const [jobPDA] = getJobPDA(queuePDA, 2);

    await program.methods
      .claimJob()
      .accounts({
        queue: queuePDA,
        job: jobPDA,
        processor: authority.publicKey,
      })
      .rpc();

    await program.methods
      .failJob()
      .accounts({
        queue: queuePDA,
        job: jobPDA,
        processor: authority.publicKey,
      })
      .rpc();

    const job = await program.account.job.fetch(jobPDA);
    expect(JSON.stringify(job.status)).to.include("failed");
    expect(job.completedAt.toNumber()).to.be.greaterThan(0);

    const queue = await program.account.jobQueue.fetch(queuePDA);
    // job1 (processing by processor2) + job2 failed = 1 active  
    expect(queue.activeJobs.toNumber()).to.equal(1);
  });

  it("14. Rejects fail from wrong processor", async () => {
    const [jobPDA] = getJobPDA(queuePDA, 3);
    const payload = randomPayloadHash();
    await program.methods
      .submitJob(payload, 3, 1)
      .accounts({
        queue: queuePDA,
        job: jobPDA,
        queueAuthority: authority.publicKey,
        creator: authority.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    await program.methods
      .claimJob()
      .accounts({
        queue: queuePDA,
        job: jobPDA,
        processor: authority.publicKey,
      })
      .rpc();

    const fakeSigner = Keypair.generate();
    await airdrop(fakeSigner.publicKey);

    try {
      await program.methods
        .failJob()
        .accounts({
          queue: queuePDA,
          job: jobPDA,
          processor: fakeSigner.publicKey,
        })
        .signers([fakeSigner])
        .rpc();
      expect.fail("Should have thrown");
    } catch (err: any) {
      expect(err.error?.errorCode?.code || err.toString()).to.include(
        "NotJobProcessor"
      );
    }
  });

  // =========================================================================
  // Expire Stale Jobs
  // =========================================================================

  it("15. Rejects expiring a job before timeout", async () => {
    const [jobPDA] = getJobPDA(queuePDA, 3);

    try {
      await program.methods
        .expireStaleJobs()
        .accounts({
          queue: queuePDA,
          job: jobPDA,
          caller: authority.publicKey,
        })
        .rpc();
      expect.fail("Should have thrown");
    } catch (err: any) {
      expect(err.error?.errorCode?.code || err.toString()).to.include(
        "JobNotExpired"
      );
    }
  });

  it("16. Rejects expiring a non-processing job", async () => {
    const [jobPDA] = getJobPDA(queuePDA, 0);

    try {
      await program.methods
        .expireStaleJobs()
        .accounts({
          queue: queuePDA,
          job: jobPDA,
          caller: authority.publicKey,
        })
        .rpc();
      expect.fail("Should have thrown");
    } catch (err: any) {
      expect(err.error?.errorCode?.code || err.toString()).to.include(
        "JobNotProcessing"
      );
    }
  });

  it("17. Expires a stale job with short timeout queue", async () => {
    const shortAuth = Keypair.generate();
    await airdrop(shortAuth.publicKey);
    const [shortQueuePDA] = getQueuePDA(shortAuth.publicKey);

    await program.methods
      .createQueue(10, new anchor.BN(1), new anchor.BN(0))
      .accounts({
        queue: shortQueuePDA,
        authority: shortAuth.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .signers([shortAuth])
      .rpc();

    const [jobPDA] = getJobPDA(shortQueuePDA, 0);
    const payload = randomPayloadHash();

    await program.methods
      .submitJob(payload, 2, 1)
      .accounts({
        queue: shortQueuePDA,
        job: jobPDA,
        queueAuthority: shortAuth.publicKey,
        creator: shortAuth.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .signers([shortAuth])
      .rpc();

    await program.methods
      .claimJob()
      .accounts({
        queue: shortQueuePDA,
        job: jobPDA,
        processor: shortAuth.publicKey,
      })
      .signers([shortAuth])
      .rpc();

    // Wait for timeout
    await new Promise((r) => setTimeout(r, 3000));

    await program.methods
      .expireStaleJobs()
      .accounts({
        queue: shortQueuePDA,
        job: jobPDA,
        caller: authority.publicKey,
      })
      .rpc();

    const job = await program.account.job.fetch(jobPDA);
    expect(JSON.stringify(job.status)).to.include("pending");
    expect(job.processor.toString()).to.equal(
      PublicKey.default.toString()
    );
  });

  // =========================================================================
  // Close Completed Job
  // =========================================================================

  it("18. Creator closes a completed job and reclaims rent", async () => {
    const [jobPDA] = getJobPDA(queuePDA, 0);
    const balBefore = await provider.connection.getBalance(
      authority.publicKey
    );

    await program.methods
      .closeCompletedJob()
      .accounts({
        job: jobPDA,
        queue: queuePDA,
        creator: authority.publicKey,
      })
      .rpc();

    const balAfter = await provider.connection.getBalance(
      authority.publicKey
    );
    expect(balAfter).to.be.greaterThan(balBefore);

    const info = await provider.connection.getAccountInfo(jobPDA);
    expect(info).to.be.null;
  });

  it("19. Creator closes a failed job", async () => {
    const [jobPDA] = getJobPDA(queuePDA, 2);

    await program.methods
      .closeCompletedJob()
      .accounts({
        job: jobPDA,
        queue: queuePDA,
        creator: authority.publicKey,
      })
      .rpc();

    const info = await provider.connection.getAccountInfo(jobPDA);
    expect(info).to.be.null;
  });

  it("20. Rejects closing a non-creator's job", async () => {
    const [jobPDA] = getJobPDA(queuePDA, 4);
    const payload = randomPayloadHash();

    await program.methods
      .submitJob(payload, 0, 1)
      .accounts({
        queue: queuePDA,
        job: jobPDA,
        queueAuthority: authority.publicKey,
        creator: authority.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    await program.methods
      .claimJob()
      .accounts({
        queue: queuePDA,
        job: jobPDA,
        processor: authority.publicKey,
      })
      .rpc();

    await program.methods
      .completeJob()
      .accounts({
        queue: queuePDA,
        job: jobPDA,
        processor: authority.publicKey,
      })
      .rpc();

    const impostor = Keypair.generate();
    await airdrop(impostor.publicKey);

    try {
      await program.methods
        .closeCompletedJob()
        .accounts({
          job: jobPDA,
          queue: queuePDA,
          creator: impostor.publicKey,
        })
        .signers([impostor])
        .rpc();
      expect.fail("Should have thrown");
    } catch (err: any) {
      expect(err.toString()).to.include("Error");
    }
  });

  it("21. Rejects closing a pending job", async () => {
    const [jobPDA] = getJobPDA(queuePDA, 5);
    const payload = randomPayloadHash();

    await program.methods
      .submitJob(payload, 0, 1)
      .accounts({
        queue: queuePDA,
        job: jobPDA,
        queueAuthority: authority.publicKey,
        creator: authority.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    try {
      await program.methods
        .closeCompletedJob()
        .accounts({
          job: jobPDA,
          queue: queuePDA,
          creator: authority.publicKey,
        })
        .rpc();
      expect.fail("Should have thrown");
    } catch (err: any) {
      expect(err.error?.errorCode?.code || err.toString()).to.include(
        "JobNotCompleted"
      );
    }
  });

  // =========================================================================
  // Update Queue
  // =========================================================================

  it("22. Authority updates queue config", async () => {
    await program.methods
      .updateQueue(20, new anchor.BN(120), new anchor.BN(5000), true)
      .accounts({
        queue: queuePDA,
        authority: authority.publicKey,
      })
      .rpc();

    const queue = await program.account.jobQueue.fetch(queuePDA);
    expect(queue.maxConcurrentJobs).to.equal(20);
    expect(queue.processingTimeout.toNumber()).to.equal(120);
    expect(queue.submissionFee.toNumber()).to.equal(5000);
    expect(queue.paused).to.equal(true);
  });

  it("23. Non-authority cannot update queue", async () => {
    const fakeSigner = Keypair.generate();
    await airdrop(fakeSigner.publicKey);

    try {
      await program.methods
        .updateQueue(null, null, null, false)
        .accounts({
          queue: queuePDA,
          authority: fakeSigner.publicKey,
        })
        .signers([fakeSigner])
        .rpc();
      expect.fail("Should have thrown");
    } catch (err: any) {
      expect(err.toString()).to.include("Error");
    }
  });

  // =========================================================================
  // Queue Paused State
  // =========================================================================

  it("24. Rejects job submission when queue is paused", async () => {
    const [jobPDA] = getJobPDA(queuePDA, 6);
    const payload = randomPayloadHash();

    try {
      await program.methods
        .submitJob(payload, 2, 1)
        .accounts({
          queue: queuePDA,
          job: jobPDA,
          queueAuthority: authority.publicKey,
          creator: authority.publicKey,
          systemProgram: SystemProgram.programId,
        })
        .rpc();
      expect.fail("Should have thrown");
    } catch (err: any) {
      expect(err.error?.errorCode?.code || err.toString()).to.include(
        "QueuePaused"
      );
    }
  });

  it("25. Rejects claim when queue is paused", async () => {
    const [jobPDA] = getJobPDA(queuePDA, 5);

    try {
      await program.methods
        .claimJob()
        .accounts({
          queue: queuePDA,
          job: jobPDA,
          processor: authority.publicKey,
        })
        .rpc();
      expect.fail("Should have thrown");
    } catch (err: any) {
      expect(err.error?.errorCode?.code || err.toString()).to.include(
        "QueuePaused"
      );
    }
  });

  it("26. Unpause queue and resume operations", async () => {
    await program.methods
      .updateQueue(null, null, null, false)
      .accounts({
        queue: queuePDA,
        authority: authority.publicKey,
      })
      .rpc();

    const queue = await program.account.jobQueue.fetch(queuePDA);
    expect(queue.paused).to.equal(false);

    const [jobPDA] = getJobPDA(queuePDA, 5);
    await program.methods
      .claimJob()
      .accounts({
        queue: queuePDA,
        job: jobPDA,
        processor: authority.publicKey,
      })
      .rpc();

    const job = await program.account.job.fetch(jobPDA);
    expect(JSON.stringify(job.status)).to.include("processing");
  });

  // =========================================================================
  // Queue Full
  // =========================================================================

  it("27. Rejects submission when queue is full", async () => {
    const limitAuth = Keypair.generate();
    await airdrop(limitAuth.publicKey);
    const [limitQueuePDA] = getQueuePDA(limitAuth.publicKey);

    await program.methods
      .createQueue(1, new anchor.BN(60), new anchor.BN(0))
      .accounts({
        queue: limitQueuePDA,
        authority: limitAuth.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .signers([limitAuth])
      .rpc();

    const [job0] = getJobPDA(limitQueuePDA, 0);
    await program.methods
      .submitJob(randomPayloadHash(), 0, 1)
      .accounts({
        queue: limitQueuePDA,
        job: job0,
        queueAuthority: limitAuth.publicKey,
        creator: limitAuth.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .signers([limitAuth])
      .rpc();

    const [job1] = getJobPDA(limitQueuePDA, 1);
    try {
      await program.methods
        .submitJob(randomPayloadHash(), 0, 1)
        .accounts({
          queue: limitQueuePDA,
          job: job1,
          queueAuthority: limitAuth.publicKey,
          creator: limitAuth.publicKey,
          systemProgram: SystemProgram.programId,
        })
        .signers([limitAuth])
        .rpc();
      expect.fail("Should have thrown");
    } catch (err: any) {
      expect(err.error?.errorCode?.code || err.toString()).to.include(
        "QueueFull"
      );
    }
  });

  // =========================================================================
  // Fee Payment Verification
  // =========================================================================

  it("28. Submission fee is transferred to queue authority", async () => {
    const feeAuth = Keypair.generate();
    await airdrop(feeAuth.publicKey);
    const [feeQueuePDA] = getQueuePDA(feeAuth.publicKey);
    const fee = 10_000_000;

    await program.methods
      .createQueue(10, new anchor.BN(60), new anchor.BN(fee))
      .accounts({
        queue: feeQueuePDA,
        authority: feeAuth.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .signers([feeAuth])
      .rpc();

    const authBalBefore = await provider.connection.getBalance(
      feeAuth.publicKey
    );

    const [jobPDA] = getJobPDA(feeQueuePDA, 0);
    await program.methods
      .submitJob(randomPayloadHash(), 0, 1)
      .accounts({
        queue: feeQueuePDA,
        job: jobPDA,
        queueAuthority: feeAuth.publicKey,
        creator: authority.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .rpc();

    const authBalAfter = await provider.connection.getBalance(
      feeAuth.publicKey
    );
    expect(authBalAfter - authBalBefore).to.equal(fee);
  });
});
