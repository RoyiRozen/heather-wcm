import { useRef, useState } from 'react';
import { AlertCircle, Upload } from 'lucide-react';
import { api } from '../api';

interface DischargeSummaryUploadProps {
  patientId: string;
  onUploaded?: () => void;
  size?: 'sm' | 'md';
}

export default function DischargeSummaryUpload({ patientId, onUploaded, size = 'md' }: DischargeSummaryUploadProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastUploadedAt, setLastUploadedAt] = useState<string | null>(null);

  const handleClick = () => {
    setError(null);
    fileInputRef.current?.click();
  };

  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    setUploading(true);
    setError(null);
    try {
      await api.uploadDischargeSummary(patientId, file);
      setLastUploadedAt(new Date().toISOString());
      onUploaded?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setUploading(false);
      event.target.value = '';
    }
  };

  const buttonClasses =
    size === 'sm'
      ? 'min-h-[40px] px-3.5 text-sm'
      : 'min-h-[44px] px-4 text-sm md:text-[15px]';

  return (
    <div className="flex flex-col gap-2">
      <input
        type="file"
        accept=".pdf,.txt,.png,.jpg,.jpeg,.webp"
        ref={fileInputRef}
        className="hidden"
        onChange={handleFileChange}
      />
      <button
        onClick={handleClick}
        disabled={uploading}
        className={`inline-flex items-center justify-center gap-2 rounded-xl border border-gray-300 bg-white font-semibold text-gray-800 transition-colors hover:border-sky-600 hover:bg-sky-50 disabled:cursor-not-allowed disabled:opacity-50 ${buttonClasses}`}
      >
        <Upload size={16} aria-hidden="true" className="flex-shrink-0" />
        {uploading ? 'Uploading…' : 'Upload Discharge Summary'}
      </button>
      {!error && !lastUploadedAt && (
        <p className="text-[13px] leading-snug text-gray-600">
          PDF (including scanned), image, or text. We extract demographics, medications,
          follow-up appointments, and phone numbers automatically.
        </p>
      )}
      {error && (
        <p role="alert" className="flex items-start gap-1.5 text-[13px] font-medium leading-snug text-red-700">
          <AlertCircle size={14} aria-hidden="true" className="mt-0.5 flex-shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </p>
      )}
      {lastUploadedAt && (
        <p className="text-[13px] leading-snug text-gray-600">
          Last uploaded {new Date(lastUploadedAt).toLocaleString()}
        </p>
      )}
    </div>
  );
}
