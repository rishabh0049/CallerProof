'use client';

export default function Failure({ reset }: { error: Error; reset: () => void }) {
  return (
    <>
      <h1>Could not read the ledger</h1>
      <p className="muted">
        The server log has the details. Check <code>CALLERPROOF_LEDGER_DIR</code> or{' '}
        <code>DATABASE_URL</code>, then try again.
      </p>
      <p>
        <button type="button" onClick={reset}>
          Try again
        </button>
      </p>
    </>
  );
}
