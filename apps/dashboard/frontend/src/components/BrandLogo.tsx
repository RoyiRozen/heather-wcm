interface BrandLogoProps {
  variant?: 'horizontal' | 'stacked' | 'mark' | 'notext';
  className?: string;
  alt?: string;
  loading?: 'eager' | 'lazy';
}

const SOURCES = {
  horizontal: '/brand/medcomm-horizontal.svg',
  stacked: '/brand/medcomm-stacked.svg',
  mark: '/brand/medcomm-mark.png',
  notext: '/brand/medcomm-horizontal.svg',
} as const;

export default function BrandLogo({
  variant = 'horizontal',
  className = 'h-10 w-auto',
  alt,
  loading = 'eager',
}: BrandLogoProps) {
  const resolvedAlt = alt || (variant === 'horizontal' || variant === 'stacked' ? 'MedComm' : 'MedComm icon');

  return (
    <img
      src={SOURCES[variant]}
      alt={resolvedAlt}
      className={className}
      loading={loading}
      decoding="async"
    />
  );
}
