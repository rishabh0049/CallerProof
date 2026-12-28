import { type ConsumerVerdict, VERDICT_LABELS } from 'callerproof/ledger';

// Each verdict has its own shape, so colour is never the only signal.
const ICONS: Record<ConsumerVerdict, string> = {
  broken:
    'M5 1h6l4 4v6l-4 4H5l-4-4V5zm.8 3.4L4.4 5.8 6.6 8l-2.2 2.2 1.4 1.4L8 9.4l2.2 2.2 1.4-1.4L9.4 8l2.2-2.2-1.4-1.4L8 6.6z',
  changed: 'M8 1 15.5 14.5H.5zM7 6v4h2V6zm0 5v2h2v-2z',
  inconclusive:
    'M8 .5a7.5 7.5 0 1 1 0 15 7.5 7.5 0 0 1 0-15zM7 11v2h2v-2zm1-8a3 3 0 0 0-3 3h2a1 1 0 1 1 1.6.8C7.6 7.5 7 8.2 7 9.3V10h2v-.5c0-.9 2-1.4 2-3.5a3 3 0 0 0-3-3z',
  unexercised: 'M8 .5a7.5 7.5 0 1 1 0 15 7.5 7.5 0 0 1 0-15zM4 7v2h8V7z',
  compatible:
    'M8 .5a7.5 7.5 0 1 1 0 15 7.5 7.5 0 0 1 0-15zm3 4.8L7 9.4 5 7.4 3.6 8.8 7 12.2l5.4-5.5z',
};

export function Verdict({ value }: { value: ConsumerVerdict }) {
  return (
    <span className="verdict">
      <svg className={`icon icon-${value}`} viewBox="0 0 16 16" aria-hidden="true">
        <path fillRule="evenodd" d={ICONS[value]} />
      </svg>
      {VERDICT_LABELS[value]}
    </span>
  );
}
