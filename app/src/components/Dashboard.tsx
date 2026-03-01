import React, { useState, useEffect, useCallback } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import * as anchor from "@coral-xyz/anchor";

const PROGRAM_ID = new PublicKey("CpdeyQWY8ZeAdXyCz5gyicSP12oFL8w8wfxQRAVvejS2");

const styles = {
  card: {
    background: "#1a1a2e",
    borderRadius: "12px",
    padding: "1.5rem",
    marginBottom: "1.5rem",
    border: "1px solid #2a2a4a",
  } as React.CSSProperties,
  button: {
    background: "#9945FF",
    color: "#fff",
    border: "none",
    borderRadius: "8px",
    padding: "0.75rem 1.5rem",
    cursor: "pointer",
    fontSize: "0.9rem",
    fontWeight: 600,
  } as React.CSSProperties,
  buttonSecondary: {
    background: "#14F195",
    color: "#0a0a0a",
    border: "none",
    borderRadius: "8px",
    padding: "0.5rem 1rem",
    cursor: "pointer",
    fontSize: "0.85rem",
    fontWeight: 600,
    marginRight: "0.5rem",
  } as React.CSSProperties,
  input: {
    background: "#0f0f23",
    border: "1px solid #2a2a4a",
    borderRadius: "8px",
    padding: "0.6rem 1rem",
    color: "#e0e0e0",
    width: "100%",
    marginBottom: "0.75rem",
    fontSize: "0.9rem",
  } as React.CSSProperties,
  badge: (color: string) =>
    ({
      display: "inline-block",
      padding: "0.2rem 0.6rem",
      borderRadius: "4px",
      fontSize: "0.75rem",
      fontWeight: 700,
      background: color,
      color: "#fff",
    } as React.CSSProperties),
  grid: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
    gap: "1rem",
    marginTop: "1rem",
  } as React.CSSProperties,
  stat: {
    textAlign: "center" as const,
    padding: "1rem",
    background: "#0f0f23",
    borderRadius: "8px",
  } as React.CSSProperties,
};

const STATUS_COLORS: Record<string, string> = {
  pending: "#f59e0b",
  processing: "#3b82f6",
  completed: "#22c55e",
  failed: "#ef4444",
};

interface QueueData {
  authority: PublicKey;
  totalJobs: anchor.BN;
  activeJobs: anchor.BN;
  maxConcurrentJobs: number;
  processingTimeout: anchor.BN;
  submissionFee: anchor.BN;
  paused: boolean;
}

interface JobData {
  address: PublicKey;
  queue: PublicKey;
  creator: PublicKey;
  processor: PublicKey;
  payloadHash: number[];
  status: any;
  priority: number;
  retries: number;
  maxRetries: number;
  createdAt: anchor.BN;
  claimedAt: anchor.BN;
  completedAt: anchor.BN;
  jobIndex: anchor.BN;
}

function getQueuePDA(authority: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("job_queue"), authority.toBuffer()],
    PROGRAM_ID
  )[0];
}

function getJobPDA(queue: PublicKey, jobIndex: number): PublicKey {
  const idx = new anchor.BN(jobIndex);
  return PublicKey.findProgramAddressSync(
    [Buffer.from("job"), queue.toBuffer(), idx.toArrayLike(Buffer, "le", 8)],
    PROGRAM_ID
  )[0];
}

const Dashboard: React.FC = () => {
  const { connection } = useConnection();
  const wallet = useWallet();
  const [queueAddress, setQueueAddress] = useState("");
  const [queueData, setQueueData] = useState<QueueData | null>(null);
  const [jobs, setJobs] = useState<JobData[]>([]);
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState("");

  // Submit job form
  const [submitPayload, setSubmitPayload] = useState("");
  const [submitMaxRetries, setSubmitMaxRetries] = useState("3");
  const [submitPriority, setSubmitPriority] = useState("0");

  const showMessage = (msg: string) => {
    setMessage(msg);
    setTimeout(() => setMessage(""), 5000);
  };

  const fetchQueue = useCallback(async () => {
    if (!queueAddress) return;
    setLoading(true);
    try {
      const info = await connection.getAccountInfo(new PublicKey(queueAddress));
      if (!info) {
        showMessage("Queue not found");
        return;
      }
      // Decode using a minimal approach (discriminator + fields)
      const data = info.data;
      const authority = new PublicKey(data.slice(8, 40));
      const totalJobs = new anchor.BN(data.slice(40, 48), "le");
      const activeJobs = new anchor.BN(data.slice(48, 56), "le");
      const maxConcurrentJobs = data.readUInt16LE(56);
      const processingTimeout = new anchor.BN(data.slice(58, 66), "le");
      const submissionFee = new anchor.BN(data.slice(66, 74), "le");
      const paused = data[74] === 1;

      setQueueData({
        authority,
        totalJobs,
        activeJobs,
        maxConcurrentJobs,
        processingTimeout,
        submissionFee,
        paused,
      });

      // Fetch jobs
      const jobList: JobData[] = [];
      const total = totalJobs.toNumber();
      for (let i = 0; i < total; i++) {
        const jobAddr = getJobPDA(new PublicKey(queueAddress), i);
        try {
          const jobInfo = await connection.getAccountInfo(jobAddr);
          if (!jobInfo) continue;
          const d = jobInfo.data;
          const statusByte = d[112];
          const statusMap: Record<number, string> = {
            0: "pending",
            1: "processing",
            2: "completed",
            3: "failed",
          };
          jobList.push({
            address: jobAddr,
            queue: new PublicKey(d.slice(8, 40)),
            creator: new PublicKey(d.slice(40, 72)),
            processor: new PublicKey(d.slice(72, 104)),
            payloadHash: Array.from(d.slice(104, 136)),
            status: { [statusMap[statusByte] || "unknown"]: {} },
            priority: d[113],
            retries: d[114],
            maxRetries: d[115],
            createdAt: new anchor.BN(d.slice(116, 124), "le"),
            claimedAt: new anchor.BN(d.slice(124, 132), "le"),
            completedAt: new anchor.BN(d.slice(132, 140), "le"),
            jobIndex: new anchor.BN(d.slice(140, 148), "le"),
          });
        } catch {
          // Job closed
        }
      }
      setJobs(jobList);
    } catch (e: any) {
      showMessage(`Error: ${e.message}`);
    }
    setLoading(false);
  }, [queueAddress, connection]);

  const getStatusKey = (status: any): string => Object.keys(status)[0];

  const filteredJobs =
    statusFilter === "all"
      ? jobs
      : jobs.filter((j) => getStatusKey(j.status) === statusFilter);

  return (
    <div>
      {/* Wallet Connect */}
      <div style={{ textAlign: "right", marginBottom: "1.5rem" }}>
        <WalletMultiButton />
      </div>

      {message && (
        <div
          style={{
            background: "#2a2a4a",
            padding: "0.75rem 1rem",
            borderRadius: "8px",
            marginBottom: "1rem",
            textAlign: "center",
          }}
        >
          {message}
        </div>
      )}

      {/* Queue Lookup */}
      <div style={styles.card}>
        <h2 style={{ marginBottom: "1rem" }}>🔍 Queue Lookup</h2>
        <div style={{ display: "flex", gap: "0.5rem" }}>
          <input
            style={{ ...styles.input, marginBottom: 0, flex: 1 }}
            placeholder="Queue PDA address..."
            value={queueAddress}
            onChange={(e) => setQueueAddress(e.target.value)}
          />
          <button style={styles.button} onClick={fetchQueue} disabled={loading}>
            {loading ? "Loading..." : "Fetch"}
          </button>
        </div>
        {wallet.publicKey && (
          <button
            style={{ ...styles.buttonSecondary, marginTop: "0.75rem" }}
            onClick={() =>
              setQueueAddress(getQueuePDA(wallet.publicKey!).toString())
            }
          >
            Use My Queue
          </button>
        )}
      </div>

      {/* Queue Stats */}
      {queueData && (
        <div style={styles.card}>
          <h2 style={{ marginBottom: "0.5rem" }}>
            📊 Queue Status{" "}
            {queueData.paused && (
              <span style={styles.badge("#ef4444")}>PAUSED</span>
            )}
          </h2>
          <p style={{ fontSize: "0.8rem", color: "#888", marginBottom: "1rem" }}>
            Authority: {queueData.authority.toString()}
          </p>
          <div style={styles.grid}>
            <div style={styles.stat}>
              <div style={{ fontSize: "1.5rem", fontWeight: 700 }}>
                {queueData.totalJobs.toString()}
              </div>
              <div style={{ fontSize: "0.75rem", color: "#888" }}>Total Jobs</div>
            </div>
            <div style={styles.stat}>
              <div style={{ fontSize: "1.5rem", fontWeight: 700, color: "#14F195" }}>
                {queueData.activeJobs.toString()}
              </div>
              <div style={{ fontSize: "0.75rem", color: "#888" }}>Active Jobs</div>
            </div>
            <div style={styles.stat}>
              <div style={{ fontSize: "1.5rem", fontWeight: 700 }}>
                {queueData.maxConcurrentJobs}
              </div>
              <div style={{ fontSize: "0.75rem", color: "#888" }}>Max Concurrent</div>
            </div>
            <div style={styles.stat}>
              <div style={{ fontSize: "1.5rem", fontWeight: 700 }}>
                {queueData.processingTimeout.toString()}s
              </div>
              <div style={{ fontSize: "0.75rem", color: "#888" }}>Timeout</div>
            </div>
            <div style={styles.stat}>
              <div style={{ fontSize: "1.5rem", fontWeight: 700 }}>
                {(queueData.submissionFee.toNumber() / 1e9).toFixed(4)}
              </div>
              <div style={{ fontSize: "0.75rem", color: "#888" }}>Fee (SOL)</div>
            </div>
          </div>
        </div>
      )}

      {/* Submit Job */}
      {queueData && wallet.publicKey && (
        <div style={styles.card}>
          <h2 style={{ marginBottom: "1rem" }}>✍️ Submit Job</h2>
          <input
            style={styles.input}
            placeholder="Payload hash (64 hex chars)..."
            value={submitPayload}
            onChange={(e) => setSubmitPayload(e.target.value)}
          />
          <div style={{ display: "flex", gap: "0.5rem" }}>
            <input
              style={{ ...styles.input, flex: 1 }}
              placeholder="Max Retries"
              type="number"
              value={submitMaxRetries}
              onChange={(e) => setSubmitMaxRetries(e.target.value)}
            />
            <input
              style={{ ...styles.input, flex: 1 }}
              placeholder="Priority"
              type="number"
              value={submitPriority}
              onChange={(e) => setSubmitPriority(e.target.value)}
            />
          </div>
          <button style={styles.button} disabled={!submitPayload}>
            Submit Job
          </button>
        </div>
      )}

      {/* Job List */}
      {queueData && (
        <div style={styles.card}>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              marginBottom: "1rem",
            }}
          >
            <h2>📋 Jobs ({filteredJobs.length})</h2>
            <div>
              {["all", "pending", "processing", "completed", "failed"].map(
                (s) => (
                  <button
                    key={s}
                    onClick={() => setStatusFilter(s)}
                    style={{
                      ...styles.buttonSecondary,
                      background:
                        statusFilter === s
                          ? s === "all"
                            ? "#9945FF"
                            : STATUS_COLORS[s]
                          : "#2a2a4a",
                      color: "#fff",
                    }}
                  >
                    {s.charAt(0).toUpperCase() + s.slice(1)}
                  </button>
                )
              )}
            </div>
          </div>

          {filteredJobs.length === 0 ? (
            <p style={{ textAlign: "center", color: "#666", padding: "2rem" }}>
              No jobs found
            </p>
          ) : (
            <div>
              {filteredJobs.map((job) => {
                const statusKey = getStatusKey(job.status);
                return (
                  <div
                    key={job.address.toString()}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      padding: "0.75rem 1rem",
                      background: "#0f0f23",
                      borderRadius: "8px",
                      marginBottom: "0.5rem",
                      borderLeft: `3px solid ${STATUS_COLORS[statusKey] || "#666"}`,
                    }}
                  >
                    <div>
                      <span style={{ fontWeight: 700 }}>
                        #{job.jobIndex.toString()}
                      </span>
                      <span
                        style={{
                          ...styles.badge(STATUS_COLORS[statusKey] || "#666"),
                          marginLeft: "0.75rem",
                        }}
                      >
                        {statusKey.toUpperCase()}
                      </span>
                      <span
                        style={{
                          marginLeft: "0.75rem",
                          fontSize: "0.8rem",
                          color: "#888",
                        }}
                      >
                        Priority: {job.priority} | Retries: {job.retries}/
                        {job.maxRetries}
                      </span>
                    </div>
                    <div>
                      {statusKey === "pending" && wallet.publicKey && (
                        <button style={styles.buttonSecondary}>Claim</button>
                      )}
                      {statusKey === "processing" &&
                        wallet.publicKey?.toString() ===
                          job.processor.toString() && (
                          <button style={styles.buttonSecondary}>Complete</button>
                        )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default Dashboard;
