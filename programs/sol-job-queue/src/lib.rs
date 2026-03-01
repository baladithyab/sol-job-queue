use anchor_lang::prelude::*;
use anchor_lang::system_program;

declare_id!("CpdeyQWY8ZeAdXyCz5gyicSP12oFL8w8wfxQRAVvejS2");

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/// Discriminator (8) + authority (32) + total_jobs (8) + active_jobs (8)
/// + max_concurrent_jobs (2) + processing_timeout (8) + submission_fee (8)
/// + paused (1) + bump (1)
pub const JOB_QUEUE_SIZE: usize = 8 + 32 + 8 + 8 + 2 + 8 + 8 + 1 + 1;

/// Discriminator (8) + queue (32) + creator (32) + processor (32)
/// + payload_hash (32) + status (1) + priority (1) + retries (1)
/// + max_retries (1) + created_at (8) + claimed_at (8) + completed_at (8)
/// + job_index (8) + bump (1)
pub const JOB_SIZE: usize = 8 + 32 + 32 + 32 + 32 + 1 + 1 + 1 + 1 + 8 + 8 + 8 + 8 + 1;

// ---------------------------------------------------------------------------
// Program
// ---------------------------------------------------------------------------

#[program]
pub mod sol_job_queue {
    use super::*;

    /// Initialize a new job queue with configuration parameters.
    pub fn create_queue(
        ctx: Context<CreateQueue>,
        max_concurrent_jobs: u16,
        processing_timeout_sec: i64,
        submission_fee_lamports: u64,
    ) -> Result<()> {
        require!(processing_timeout_sec > 0, ErrorCode::InvalidTimeout);
        require!(max_concurrent_jobs > 0, ErrorCode::InvalidMaxJobs);

        let queue = &mut ctx.accounts.queue;
        queue.authority = ctx.accounts.authority.key();
        queue.total_jobs = 0;
        queue.active_jobs = 0;
        queue.max_concurrent_jobs = max_concurrent_jobs;
        queue.processing_timeout = processing_timeout_sec;
        queue.submission_fee = submission_fee_lamports;
        queue.paused = false;
        queue.bump = ctx.bumps.queue;

        msg!("Queue created: authority={}", queue.authority);
        Ok(())
    }

    /// Submit a new job to the queue. The submitter pays the submission fee
    /// (transferred to the queue authority) and rent for the Job account.
    pub fn submit_job(
        ctx: Context<SubmitJob>,
        payload_hash: [u8; 32],
        max_retries: u8,
        priority: u8,
    ) -> Result<()> {
        let queue = &mut ctx.accounts.queue;
        require!(!queue.paused, ErrorCode::QueuePaused);
        require!(
            queue.active_jobs < queue.max_concurrent_jobs as u64,
            ErrorCode::QueueFull
        );

        // Transfer submission fee to queue authority
        if queue.submission_fee > 0 {
            system_program::transfer(
                CpiContext::new(
                    ctx.accounts.system_program.to_account_info(),
                    system_program::Transfer {
                        from: ctx.accounts.creator.to_account_info(),
                        to: ctx.accounts.queue_authority.to_account_info(),
                    },
                ),
                queue.submission_fee,
            )?;
        }

        let clock = Clock::get()?;
        let job_index = queue.total_jobs;
        queue.total_jobs = queue.total_jobs.checked_add(1).unwrap();
        queue.active_jobs = queue.active_jobs.checked_add(1).unwrap();

        let job = &mut ctx.accounts.job;
        job.queue = queue.key();
        job.creator = ctx.accounts.creator.key();
        job.processor = Pubkey::default();
        job.payload_hash = payload_hash;
        job.status = JobStatus::Pending;
        job.priority = priority;
        job.retries = 0;
        job.max_retries = max_retries;
        job.created_at = clock.unix_timestamp;
        job.claimed_at = 0;
        job.completed_at = 0;
        job.job_index = job_index;
        job.bump = ctx.bumps.job;

        emit!(JobSubmitted {
            queue: queue.key(),
            job: job.key(),
            creator: ctx.accounts.creator.key(),
            job_index,
        });

        msg!("Job submitted: index={}, priority={}", job_index, priority);
        Ok(())
    }

    /// A processor claims a pending job, transitioning it to Processing.
    pub fn claim_job(ctx: Context<ClaimJob>) -> Result<()> {
        let queue = &ctx.accounts.queue;
        require!(!queue.paused, ErrorCode::QueuePaused);

        let job = &mut ctx.accounts.job;
        require!(job.status == JobStatus::Pending, ErrorCode::JobNotPending);

        let clock = Clock::get()?;
        job.status = JobStatus::Processing;
        job.processor = ctx.accounts.processor.key();
        job.claimed_at = clock.unix_timestamp;

        emit!(JobClaimed {
            queue: ctx.accounts.queue.key(),
            job: job.key(),
            processor: ctx.accounts.processor.key(),
        });

        msg!("Job claimed by {}", ctx.accounts.processor.key());
        Ok(())
    }

    /// The processor who claimed the job marks it as completed.
    pub fn complete_job(ctx: Context<CompleteJob>) -> Result<()> {
        let job = &mut ctx.accounts.job;
        require!(
            job.status == JobStatus::Processing,
            ErrorCode::JobNotProcessing
        );
        require!(
            job.processor == ctx.accounts.processor.key(),
            ErrorCode::NotJobProcessor
        );

        let clock = Clock::get()?;
        job.status = JobStatus::Completed;
        job.completed_at = clock.unix_timestamp;

        let queue = &mut ctx.accounts.queue;
        queue.active_jobs = queue.active_jobs.saturating_sub(1);

        emit!(JobCompleted {
            queue: queue.key(),
            job: job.key(),
            processor: ctx.accounts.processor.key(),
        });

        msg!("Job completed by {}", ctx.accounts.processor.key());
        Ok(())
    }

    /// The processor marks the job as failed. If retries remain, reset to Pending.
    pub fn fail_job(ctx: Context<FailJob>) -> Result<()> {
        let job = &mut ctx.accounts.job;
        require!(
            job.status == JobStatus::Processing,
            ErrorCode::JobNotProcessing
        );
        require!(
            job.processor == ctx.accounts.processor.key(),
            ErrorCode::NotJobProcessor
        );

        job.retries = job.retries.checked_add(1).unwrap();

        if job.retries < job.max_retries {
            // Reset to Pending for retry
            job.status = JobStatus::Pending;
            job.processor = Pubkey::default();
            job.claimed_at = 0;

            emit!(JobFailed {
                queue: ctx.accounts.queue.key(),
                job: job.key(),
                retries_left: job.max_retries - job.retries,
            });

            msg!(
                "Job failed, retries left: {}",
                job.max_retries - job.retries
            );
        } else {
            // Permanent failure
            job.status = JobStatus::Failed;

            let clock = Clock::get()?;
            job.completed_at = clock.unix_timestamp;

            let queue = &mut ctx.accounts.queue;
            queue.active_jobs = queue.active_jobs.saturating_sub(1);

            emit!(JobFailed {
                queue: queue.key(),
                job: job.key(),
                retries_left: 0,
            });

            msg!("Job permanently failed after {} retries", job.retries);
        }

        Ok(())
    }

    /// Anyone can expire a stale Processing job that has exceeded the timeout.
    pub fn expire_stale_jobs(ctx: Context<ExpireStaleJobs>) -> Result<()> {
        let queue = &ctx.accounts.queue;
        let job = &mut ctx.accounts.job;

        require!(
            job.status == JobStatus::Processing,
            ErrorCode::JobNotProcessing
        );

        let clock = Clock::get()?;
        let elapsed = clock.unix_timestamp - job.claimed_at;
        require!(
            elapsed > queue.processing_timeout,
            ErrorCode::JobNotExpired
        );

        // Reset to Pending
        job.status = JobStatus::Pending;
        job.processor = Pubkey::default();
        job.claimed_at = 0;

        emit!(JobExpired {
            queue: queue.key(),
            job: job.key(),
        });

        msg!("Stale job expired after {}s (timeout={}s)", elapsed, queue.processing_timeout);
        Ok(())
    }

    /// The job creator can close a Completed or Failed job account to reclaim rent.
    pub fn close_completed_job(ctx: Context<CloseCompletedJob>) -> Result<()> {
        let job = &ctx.accounts.job;
        require!(
            job.status == JobStatus::Completed || job.status == JobStatus::Failed,
            ErrorCode::JobNotCompleted
        );

        msg!("Closed job, rent reclaimed by {}", ctx.accounts.creator.key());
        Ok(())
    }

    /// The queue authority can update queue configuration.
    pub fn update_queue(
        ctx: Context<UpdateQueue>,
        new_max_concurrent: Option<u16>,
        new_timeout: Option<i64>,
        new_fee: Option<u64>,
        paused: Option<bool>,
    ) -> Result<()> {
        let queue = &mut ctx.accounts.queue;

        if let Some(max) = new_max_concurrent {
            require!(max > 0, ErrorCode::InvalidMaxJobs);
            queue.max_concurrent_jobs = max;
        }
        if let Some(timeout) = new_timeout {
            require!(timeout > 0, ErrorCode::InvalidTimeout);
            queue.processing_timeout = timeout;
        }
        if let Some(fee) = new_fee {
            queue.submission_fee = fee;
        }
        if let Some(p) = paused {
            queue.paused = p;
        }

        msg!("Queue updated by {}", ctx.accounts.authority.key());
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Account Structures
// ---------------------------------------------------------------------------

#[account]
pub struct JobQueue {
    /// The wallet that created/controls this queue.
    pub authority: Pubkey,
    /// Total jobs ever submitted.
    pub total_jobs: u64,
    /// Currently active (Pending + Processing) jobs.
    pub active_jobs: u64,
    /// Maximum simultaneous active jobs.
    pub max_concurrent_jobs: u16,
    /// Seconds before a Processing job can be expired.
    pub processing_timeout: i64,
    /// Lamports charged per job submission.
    pub submission_fee: u64,
    /// Whether the queue accepts new submissions/claims.
    pub paused: bool,
    /// PDA bump seed.
    pub bump: u8,
}

#[account]
pub struct Job {
    /// The queue this job belongs to.
    pub queue: Pubkey,
    /// Who submitted the job.
    pub creator: Pubkey,
    /// Who is processing the job (Pubkey::default() if unclaimed).
    pub processor: Pubkey,
    /// Opaque hash identifying the off-chain payload.
    pub payload_hash: [u8; 32],
    /// Current lifecycle status.
    pub status: JobStatus,
    /// Higher = more urgent (application-level).
    pub priority: u8,
    /// How many times the job has been retried.
    pub retries: u8,
    /// Maximum allowed retries before permanent failure.
    pub max_retries: u8,
    /// Unix timestamp when the job was created.
    pub created_at: i64,
    /// Unix timestamp when the job was last claimed.
    pub claimed_at: i64,
    /// Unix timestamp when the job was completed/failed permanently.
    pub completed_at: i64,
    /// Sequential index within the queue.
    pub job_index: u64,
    /// PDA bump seed.
    pub bump: u8,
}

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace)]
pub enum JobStatus {
    Pending,
    Processing,
    Completed,
    Failed,
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

#[event]
pub struct JobSubmitted {
    pub queue: Pubkey,
    pub job: Pubkey,
    pub creator: Pubkey,
    pub job_index: u64,
}

#[event]
pub struct JobClaimed {
    pub queue: Pubkey,
    pub job: Pubkey,
    pub processor: Pubkey,
}

#[event]
pub struct JobCompleted {
    pub queue: Pubkey,
    pub job: Pubkey,
    pub processor: Pubkey,
}

#[event]
pub struct JobFailed {
    pub queue: Pubkey,
    pub job: Pubkey,
    pub retries_left: u8,
}

#[event]
pub struct JobExpired {
    pub queue: Pubkey,
    pub job: Pubkey,
}

// ---------------------------------------------------------------------------
// Error Codes
// ---------------------------------------------------------------------------

#[error_code]
pub enum ErrorCode {
    #[msg("The queue is paused")]
    QueuePaused,
    #[msg("The queue has reached its maximum concurrent job limit")]
    QueueFull,
    #[msg("Only the assigned processor can perform this action")]
    NotJobProcessor,
    #[msg("Job is not in Pending status")]
    JobNotPending,
    #[msg("Job is not in Processing status")]
    JobNotProcessing,
    #[msg("Job has not exceeded the processing timeout")]
    JobNotExpired,
    #[msg("Job is not in Completed or Failed status")]
    JobNotCompleted,
    #[msg("Unauthorized: only the queue authority can perform this action")]
    Unauthorized,
    #[msg("Invalid max retries value")]
    InvalidRetries,
    #[msg("Invalid processing timeout (must be > 0)")]
    InvalidTimeout,
    #[msg("Invalid max concurrent jobs (must be > 0)")]
    InvalidMaxJobs,
}

// ---------------------------------------------------------------------------
// Instruction Accounts (Contexts)
// ---------------------------------------------------------------------------

#[derive(Accounts)]
pub struct CreateQueue<'info> {
    #[account(
        init,
        payer = authority,
        space = JOB_QUEUE_SIZE,
        seeds = [b"job_queue", authority.key().as_ref()],
        bump,
    )]
    pub queue: Account<'info, JobQueue>,

    #[account(mut)]
    pub authority: Signer<'info>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(payload_hash: [u8; 32], max_retries: u8, priority: u8)]
pub struct SubmitJob<'info> {
    #[account(
        mut,
        seeds = [b"job_queue", queue.authority.as_ref()],
        bump = queue.bump,
    )]
    pub queue: Account<'info, JobQueue>,

    #[account(
        init,
        payer = creator,
        space = JOB_SIZE,
        seeds = [b"job", queue.key().as_ref(), &queue.total_jobs.to_le_bytes()],
        bump,
    )]
    pub job: Account<'info, Job>,

    /// CHECK: The queue authority receives the submission fee.
    #[account(
        mut,
        constraint = queue_authority.key() == queue.authority @ ErrorCode::Unauthorized,
    )]
    pub queue_authority: AccountInfo<'info>,

    #[account(mut)]
    pub creator: Signer<'info>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClaimJob<'info> {
    #[account(
        seeds = [b"job_queue", queue.authority.as_ref()],
        bump = queue.bump,
    )]
    pub queue: Account<'info, JobQueue>,

    #[account(
        mut,
        constraint = job.queue == queue.key(),
    )]
    pub job: Account<'info, Job>,

    #[account(mut)]
    pub processor: Signer<'info>,
}

#[derive(Accounts)]
pub struct CompleteJob<'info> {
    #[account(
        mut,
        seeds = [b"job_queue", queue.authority.as_ref()],
        bump = queue.bump,
    )]
    pub queue: Account<'info, JobQueue>,

    #[account(
        mut,
        constraint = job.queue == queue.key(),
    )]
    pub job: Account<'info, Job>,

    #[account(mut)]
    pub processor: Signer<'info>,
}

#[derive(Accounts)]
pub struct FailJob<'info> {
    #[account(
        mut,
        seeds = [b"job_queue", queue.authority.as_ref()],
        bump = queue.bump,
    )]
    pub queue: Account<'info, JobQueue>,

    #[account(
        mut,
        constraint = job.queue == queue.key(),
    )]
    pub job: Account<'info, Job>,

    #[account(mut)]
    pub processor: Signer<'info>,
}

#[derive(Accounts)]
pub struct ExpireStaleJobs<'info> {
    #[account(
        seeds = [b"job_queue", queue.authority.as_ref()],
        bump = queue.bump,
    )]
    pub queue: Account<'info, JobQueue>,

    #[account(
        mut,
        constraint = job.queue == queue.key(),
    )]
    pub job: Account<'info, Job>,

    pub caller: Signer<'info>,
}

#[derive(Accounts)]
pub struct CloseCompletedJob<'info> {
    #[account(
        mut,
        constraint = job.queue == queue.key(),
        constraint = job.creator == creator.key() @ ErrorCode::Unauthorized,
        close = creator,
    )]
    pub job: Account<'info, Job>,

    #[account(
        seeds = [b"job_queue", queue.authority.as_ref()],
        bump = queue.bump,
    )]
    pub queue: Account<'info, JobQueue>,

    #[account(mut)]
    pub creator: Signer<'info>,
}

#[derive(Accounts)]
pub struct UpdateQueue<'info> {
    #[account(
        mut,
        seeds = [b"job_queue", authority.key().as_ref()],
        bump = queue.bump,
        has_one = authority @ ErrorCode::Unauthorized,
    )]
    pub queue: Account<'info, JobQueue>,

    #[account(mut)]
    pub authority: Signer<'info>,
}
