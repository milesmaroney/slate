import { useId } from 'react';

/**
 * The Aurora S: three list rows joined at alternating ends, on a rounded tile. Keep the geometry in step with
 * `web/brand/logo.svg` (the source for the touch icons); `public/favicon.svg` is a heavier variant for 16 px.
 */
export function Logo({ size = 24, glow = false, className }: { size?: number; glow?: boolean; className?: string }) {
  const filterId = useId();
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width={size} height={size} role="img" aria-label="Slate" className={className}>
      {glow && (
        <defs>
          <filter id={filterId} x="-30%" y="-30%" width="160%" height="160%">
            <feGaussianBlur stdDeviation="2.2" result="b" />
            <feMerge>
              <feMergeNode in="b" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>
      )}
      <rect width="64" height="64" rx="16" fill="#0d0f18" />
      <rect x=".5" y=".5" width="63" height="63" rx="15.5" fill="none" stroke="#fff" strokeOpacity=".08" />
      <g fill="none" strokeWidth="7.5" strokeLinecap="round" filter={glow ? `url(#${filterId})` : undefined}>
        <path d="M48 20H22a6 6 0 0 0 0 12" stroke="#8b7bff" />
        <path d="M22 32h20a6 6 0 0 1 0 12" stroke="#47d7ff" />
        <path d="M42 44H16" stroke="#ff7ac6" />
      </g>
    </svg>
  );
}
