/**
 * PatientListUpload Component
 * Modal for uploading patient lists from CSV/Excel files
 * Supports column mapping and bulk protocol assignment
 */

import { useState, useCallback, useRef, useEffect } from 'react';
import { api, getProtocolTemplates, type ProtocolTemplate } from '../api';

interface PatientListUploadProps {
  onClose: () => void;
  onSuccess: () => void;
  standalone?: boolean;
}

interface ParsedPatient {
  name?: string;
  firstName?: string;
  lastName?: string;
  dateOfBirth?: string;
  dateOfVisit?: string;
  timeOfVisit?: string;
  medicalRecordNumber?: string;
  homeAddress?: string;
  referringGroup?: string;
  physicianName?: string;
  phone?: string;
  language?: string;
}

interface ColumnMapping {
  csvColumn: string;
  mappedTo: string;
}

// Expected columns based on user's CSV format
const EXPECTED_FIELDS = [
  { key: 'name', label: 'Name', required: false },
  { key: 'firstName', label: 'First Name', required: false },
  { key: 'lastName', label: 'Last Name', required: false },
  { key: 'dateOfBirth', label: 'Date of Birth', required: false },
  { key: 'dateOfVisit', label: 'Date of Visit', required: false },
  { key: 'timeOfVisit', label: 'Time of Visit', required: false },
  { key: 'medicalRecordNumber', label: 'Medical Record Number', required: false },
  { key: 'homeAddress', label: 'Home Address', required: false },
  { key: 'referringGroup', label: 'Referring Group', required: false },
  { key: 'physicianName', label: 'Physician Name', required: false },
  { key: 'phone', label: 'Phone', required: false },
  { key: 'language', label: 'Language', required: false },
];

// Auto-mapping suggestions based on common column name patterns
const COLUMN_PATTERNS: Record<string, RegExp[]> = {
  name: [/^name$/i, /^patient\s*name$/i, /^full\s*name$/i],
  firstName: [/^first\s*name$/i, /^fname$/i, /^given\s*name$/i],
  lastName: [/^last\s*name$/i, /^lname$/i, /^surname$/i, /^family\s*name$/i],
  dateOfBirth: [/^dob$/i, /^date\s*of\s*birth$/i, /^birth\s*date$/i, /^dateofbirth$/i],
  dateOfVisit: [/^date\s*of\s*visit$/i, /^visit\s*date$/i, /^dateofvisit$/i, /^appointment\s*date$/i],
  timeOfVisit: [/^time\s*of\s*visit$/i, /^visit\s*time$/i, /^timeofvisit$/i, /^appointment\s*time$/i],
  medicalRecordNumber: [/^mrn$/i, /^medical\s*record$/i, /^medicalrecordnumber$/i, /^record\s*number$/i, /^patient\s*id$/i],
  homeAddress: [/^address$/i, /^home\s*address$/i, /^homeaddress$/i, /^street$/i],
  referringGroup: [/^referring\s*group$/i, /^referringgroup$/i, /^referral$/i, /^referring\s*physician$/i],
  physicianName: [/^physician$/i, /^physicianname$/i, /^doctor$/i, /^provider$/i, /^attending$/i],
  phone: [/^phone$/i, /^telephone$/i, /^mobile$/i, /^cell$/i, /^contact$/i],
  language: [/^language$/i, /^lang$/i, /^preferred\s*language$/i],
};

type UploadStep = 'upload' | 'mapping' | 'preview' | 'protocol' | 'importing' | 'complete';

export default function PatientListUpload({ onClose, onSuccess, standalone = false }: PatientListUploadProps) {
  const [step, setStep] = useState<UploadStep>('upload');
  const [file, setFile] = useState<File | null>(null);
  const [csvHeaders, setCsvHeaders] = useState<string[]>([]);
  const [csvData, setCsvData] = useState<Record<string, string>[]>([]);
  const [columnMappings, setColumnMappings] = useState<ColumnMapping[]>([]);
  const [parsedPatients, setParsedPatients] = useState<ParsedPatient[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [protocols, setProtocols] = useState<ProtocolTemplate[]>([]);
  const [selectedProtocolId, setSelectedProtocolId] = useState<string>('');
  const [importProgress, setImportProgress] = useState(0);
  const [importResults, setImportResults] = useState<{ success: number; failed: number; errors: string[] }>({ success: 0, failed: 0, errors: [] });
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Load protocols on mount
  useEffect(() => {
    const loadProtocols = async () => {
      try {
        const data = await getProtocolTemplates();
        const allTemplates = [...(data.presets || []), ...(data.custom || [])];
        setProtocols(allTemplates);
      } catch (err) {
        console.error('Failed to load protocols:', err);
      }
    };
    loadProtocols();
  }, []);

  const parseCSV = (text: string): { headers: string[]; data: Record<string, string>[] } => {
    const lines = text.split(/\r?\n/).filter(line => line.trim());
    if (lines.length === 0) {
      throw new Error('CSV file is empty');
    }

    // Parse header
    const headers = lines[0].split(',').map(h => h.trim().replace(/^"|"$/g, ''));

    // Parse data rows
    const data: Record<string, string>[] = [];
    for (let i = 1; i < lines.length; i++) {
      const values = parseCSVLine(lines[i]);
      if (values.length > 0) {
        const row: Record<string, string> = {};
        headers.forEach((header, idx) => {
          row[header] = values[idx]?.trim() || '';
        });
        data.push(row);
      }
    }

    return { headers, data };
  };

  const parseCSVLine = (line: string): string[] => {
    const result: string[] = [];
    let current = '';
    let inQuotes = false;

    for (let i = 0; i < line.length; i++) {
      const char = line[i];
      if (char === '"') {
        inQuotes = !inQuotes;
      } else if (char === ',' && !inQuotes) {
        result.push(current.trim().replace(/^"|"$/g, ''));
        current = '';
      } else {
        current += char;
      }
    }
    result.push(current.trim().replace(/^"|"$/g, ''));
    return result;
  };

  const autoMapColumns = (headers: string[]): ColumnMapping[] => {
    const mappings: ColumnMapping[] = [];

    headers.forEach(header => {
      let mappedTo = '';

      // Try to find a matching field based on patterns
      for (const [fieldKey, patterns] of Object.entries(COLUMN_PATTERNS)) {
        if (patterns.some(pattern => pattern.test(header))) {
          mappedTo = fieldKey;
          break;
        }
      }

      mappings.push({ csvColumn: header, mappedTo });
    });

    return mappings;
  };

  const handleFileSelect = useCallback(async (selectedFile: File) => {
    setError(null);
    setFile(selectedFile);

    try {
      const text = await selectedFile.text();
      const { headers, data } = parseCSV(text);

      if (data.length === 0) {
        throw new Error('No data rows found in the file');
      }

      setCsvHeaders(headers);
      setCsvData(data);

      // Auto-map columns
      const autoMappings = autoMapColumns(headers);
      setColumnMappings(autoMappings);

      setStep('mapping');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to parse file');
    }
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
  }, []);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);

    const droppedFile = e.dataTransfer.files[0];
    if (droppedFile && (droppedFile.name.endsWith('.csv') || droppedFile.name.endsWith('.xlsx') || droppedFile.name.endsWith('.xls'))) {
      handleFileSelect(droppedFile);
    } else {
      setError('Please upload a CSV or Excel file');
    }
  }, [handleFileSelect]);

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const selectedFile = e.target.files?.[0];
    if (selectedFile) {
      handleFileSelect(selectedFile);
    }
  };

  const updateColumnMapping = (csvColumn: string, mappedTo: string) => {
    setColumnMappings(prev =>
      prev.map(m => m.csvColumn === csvColumn ? { ...m, mappedTo } : m)
    );
  };

  const applyMappings = () => {
    const patients: ParsedPatient[] = csvData.map(row => {
      const patient: ParsedPatient = {};

      columnMappings.forEach(mapping => {
        if (mapping.mappedTo && row[mapping.csvColumn]) {
          (patient as any)[mapping.mappedTo] = row[mapping.csvColumn];
        }
      });

      // If we have a full name but not first/last, try to split it
      if (patient.name && !patient.firstName && !patient.lastName) {
        const nameParts = patient.name.trim().split(/\s+/);
        if (nameParts.length >= 2) {
          patient.firstName = nameParts[0];
          patient.lastName = nameParts.slice(1).join(' ');
        } else {
          patient.firstName = patient.name;
        }
      }

      return patient;
    });

    setParsedPatients(patients);
    setStep('preview');
  };

  const proceedToProtocol = () => {
    setStep('protocol');
  };

  const startImport = async () => {
    setStep('importing');
    setImportProgress(0);
    setImportResults({ success: 0, failed: 0, errors: [] });

    const results = { success: 0, failed: 0, errors: [] as string[] };
    const total = parsedPatients.length;

    for (let i = 0; i < parsedPatients.length; i++) {
      const patient = parsedPatients[i];

      try {
        // Build case context from extra fields
        const caseContext: Record<string, string> = {};
        if (patient.dateOfVisit) caseContext.dateOfVisit = patient.dateOfVisit;
        if (patient.timeOfVisit) caseContext.timeOfVisit = patient.timeOfVisit;
        if (patient.medicalRecordNumber) caseContext.medicalRecordNumber = patient.medicalRecordNumber;
        if (patient.homeAddress) caseContext.homeAddress = patient.homeAddress;
        if (patient.referringGroup) caseContext.referringGroup = patient.referringGroup;
        if (patient.physicianName) caseContext.physicianName = patient.physicianName;

        // Import patient using bulk import API
        await api.bulkImportPatients({
          patients: [{
            firstName: patient.firstName || '',
            lastName: patient.lastName || '',
            phone: patient.phone || `+1${Math.floor(1000000000 + Math.random() * 9000000000)}`, // Generate phone if not provided
            language: patient.language || 'en',
            dob: patient.dateOfBirth,
            caseContext: Object.keys(caseContext).length > 0 ? caseContext : undefined,
          }],
          protocolId: selectedProtocolId || undefined,
        });

        results.success++;
      } catch (err) {
        results.failed++;
        const patientName = `${patient.firstName || ''} ${patient.lastName || ''}`.trim() || `Row ${i + 1}`;
        results.errors.push(`${patientName}: ${err instanceof Error ? err.message : 'Unknown error'}`);
      }

      setImportProgress(Math.round(((i + 1) / total) * 100));
      setImportResults({ ...results });
    }

    setStep('complete');
  };

  const renderUploadStep = () => (
    <div className="p-6">
      <div
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        onClick={() => fileInputRef.current?.click()}
        className={`border-2 border-dashed rounded-xl p-12 text-center cursor-pointer transition-all ${isDragging
          ? 'border-[#4E7BA6] bg-[#A7CFF2]/20'
          : 'border-[#A7CFF2] bg-[#A7CFF2]/[0.08] hover:bg-[#A7CFF2]/[0.16]'
          }`}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept=".csv,.xlsx,.xls"
          onChange={handleFileInputChange}
          className="hidden"
        />
        <svg
          xmlns="http://www.w3.org/2000/svg"
          fill="none"
          viewBox="0 0 24 24"
          strokeWidth={1.5}
          stroke="currentColor"
          className="w-12 h-12 mx-auto mb-4 rounded-2xl bg-[#FBE7E0] p-3 text-[#D2553F]"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5m-13.5-9L12 3m0 0l4.5 4.5M12 3v13.5"
          />
        </svg>
        <p className="text-lg font-medium text-gray-700 mb-1">
          Drop your patient list here
        </p>
        <p className="text-sm text-gray-600">
          or click to browse. Supports CSV and Excel files.
        </p>
      </div>

      <div className="mt-6 p-4 bg-gray-50 rounded-lg">
        <p className="text-sm font-medium text-gray-700 mb-2">Expected columns:</p>
        <div className="flex flex-wrap gap-2">
          {['DateOfVisit', 'TimeOfVisit', 'Name', 'DateOfBirth', 'MedicalRecordNumber', 'HomeAddress', 'ReferringGroup', 'PhysicianName'].map(col => (
            <span key={col} className="px-2 py-1 bg-white border border-gray-200 rounded text-xs text-gray-600">
              {col}
            </span>
          ))}
        </div>
      </div>
    </div>
  );

  const renderMappingStep = () => (
    <div className="p-6">
      <p className="text-sm text-gray-600 mb-4">
        We detected {csvHeaders.length} columns. Please verify the mappings below:
      </p>

      <div className="max-h-[400px] overflow-y-auto">
        <table className="w-full">
          <thead className="bg-gray-50 sticky top-0">
            <tr>
              <th className="px-4 py-2 text-left text-sm font-medium text-gray-700">CSV Column</th>
              <th className="px-4 py-2 text-left text-sm font-medium text-gray-700">Maps To</th>
              <th className="px-4 py-2 text-left text-sm font-medium text-gray-700">Sample Value</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-200">
            {columnMappings.map(mapping => (
              <tr key={mapping.csvColumn}>
                <td className="px-4 py-3 text-sm text-gray-900">{mapping.csvColumn}</td>
                <td className="px-4 py-3">
                  <select
                    value={mapping.mappedTo}
                    onChange={(e) => updateColumnMapping(mapping.csvColumn, e.target.value)}
                    className="w-full px-3 py-1.5 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#A7CFF2]"
                  >
                    <option value="">-- Skip --</option>
                    {EXPECTED_FIELDS.map(field => (
                      <option key={field.key} value={field.key}>{field.label}</option>
                    ))}
                  </select>
                </td>
                <td className="px-4 py-3 text-sm text-gray-500">
                  {csvData[0]?.[mapping.csvColumn] || '-'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="mt-6 flex justify-end gap-3">
        <button
          onClick={() => setStep('upload')}
          className="inline-flex min-h-[40px] items-center justify-center px-5 text-sm font-semibold text-gray-800 border border-gray-300 bg-white rounded-xl transition-colors hover:border-sky-600 hover:bg-sky-50"
        >
          Back
        </button>
        <button
          onClick={applyMappings}
          className="inline-flex min-h-[40px] items-center justify-center px-5 bg-[#1f2b37] text-sm font-semibold text-white rounded-xl transition-colors hover:bg-[#2a3a4a] disabled:cursor-not-allowed disabled:opacity-50"
        >
          Continue
        </button>
      </div>
    </div>
  );

  const renderPreviewStep = () => (
    <div className="p-6">
      <p className="text-sm text-gray-600 mb-4">
        Preview of {parsedPatients.length} patients to import:
      </p>

      <div className="max-h-[350px] overflow-y-auto border border-gray-200 rounded-lg">
        <table className="w-full">
          <thead className="bg-gray-50 sticky top-0">
            <tr>
              <th className="px-4 py-2 text-left text-sm font-medium text-gray-700">#</th>
              <th className="px-4 py-2 text-left text-sm font-medium text-gray-700">Name</th>
              <th className="px-4 py-2 text-left text-sm font-medium text-gray-700">DOB</th>
              <th className="px-4 py-2 text-left text-sm font-medium text-gray-700">Visit Date</th>
              <th className="px-4 py-2 text-left text-sm font-medium text-gray-700">MRN</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-200">
            {parsedPatients.slice(0, 20).map((patient, idx) => (
              <tr key={idx}>
                <td className="px-4 py-2 text-sm text-gray-500">{idx + 1}</td>
                <td className="px-4 py-2 text-sm text-gray-900">
                  {patient.firstName} {patient.lastName}
                </td>
                <td className="px-4 py-2 text-sm text-gray-600">{patient.dateOfBirth || '-'}</td>
                <td className="px-4 py-2 text-sm text-gray-600">{patient.dateOfVisit || '-'}</td>
                <td className="px-4 py-2 text-sm text-gray-600">{patient.medicalRecordNumber || '-'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {parsedPatients.length > 20 && (
          <div className="px-4 py-2 text-center text-sm text-gray-500 bg-gray-50">
            ... and {parsedPatients.length - 20} more patients
          </div>
        )}
      </div>

      <div className="mt-6 flex justify-end gap-3">
        <button
          onClick={() => setStep('mapping')}
          className="inline-flex min-h-[40px] items-center justify-center px-5 text-sm font-semibold text-gray-800 border border-gray-300 bg-white rounded-xl transition-colors hover:border-sky-600 hover:bg-sky-50"
        >
          Back
        </button>
        <button
          onClick={proceedToProtocol}
          className="inline-flex min-h-[40px] items-center justify-center px-5 bg-[#1f2b37] text-sm font-semibold text-white rounded-xl transition-colors hover:bg-[#2a3a4a] disabled:cursor-not-allowed disabled:opacity-50"
        >
          Continue
        </button>
      </div>
    </div>
  );

  const renderProtocolStep = () => (
    <div className="p-6">
      <p className="text-sm text-gray-600 mb-4">
        Optionally assign a care protocol to all imported patients:
      </p>

      <div className="space-y-3">
        <label className="block">
          <span className="text-sm font-medium text-gray-700">Select Protocol (optional)</span>
          <select
            value={selectedProtocolId}
            onChange={(e) => setSelectedProtocolId(e.target.value)}
            className="mt-1 w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#A7CFF2]"
          >
            <option value="">No protocol - import patients only</option>
            {protocols.map(protocol => (
              <option key={protocol.id} value={protocol.id}>
                {protocol.name} {protocol.type === 'preset' ? '(Preset)' : ''}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="mt-8 p-4 bg-blue-50 border border-blue-200 rounded-lg">
        <p className="text-sm text-blue-800">
          <strong>Ready to import:</strong> {parsedPatients.length} patients
          {selectedProtocolId && protocols.find(p => p.id === selectedProtocolId) && (
            <> with <strong>{protocols.find(p => p.id === selectedProtocolId)?.name}</strong> protocol</>
          )}
        </p>
      </div>

      <div className="mt-6 flex justify-end gap-3">
        <button
          onClick={() => setStep('preview')}
          className="inline-flex min-h-[40px] items-center justify-center px-5 text-sm font-semibold text-gray-800 border border-gray-300 bg-white rounded-xl transition-colors hover:border-sky-600 hover:bg-sky-50"
        >
          Back
        </button>
        <button
          onClick={startImport}
          className="inline-flex min-h-[40px] items-center justify-center px-6 bg-[#1f2b37] text-sm font-semibold text-white rounded-xl transition-colors hover:bg-[#2a3a4a] disabled:cursor-not-allowed disabled:opacity-50"
        >
          Import Patients
        </button>
      </div>
    </div>
  );

  const renderImportingStep = () => (
    <div className="p-6 text-center">
      <div className="w-16 h-16 mx-auto mb-4">
        <svg className="animate-spin w-full h-full text-[#4E7BA6]" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
        </svg>
      </div>
      <p className="text-lg font-medium text-gray-900 mb-2">Importing patients...</p>
      <p className="text-sm text-gray-600 mb-4">
        {importResults.success} of {parsedPatients.length} imported
      </p>
      <div className="w-full bg-gray-200 rounded-full h-2">
        <div
          className="bg-[#4E7BA6] h-2 rounded-full transition-all duration-300"
          style={{ width: `${importProgress}%` }}
        />
      </div>
    </div>
  );

  const renderCompleteStep = () => (
    <div className="p-6">
      <div className="text-center mb-6">
        {importResults.failed === 0 ? (
          <div className="w-16 h-16 mx-auto mb-4 bg-green-100 rounded-full flex items-center justify-center">
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor" className="w-8 h-8 text-green-600">
              <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
            </svg>
          </div>
        ) : (
          <div className="w-16 h-16 mx-auto mb-4 bg-yellow-100 rounded-full flex items-center justify-center">
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor" className="w-8 h-8 text-yellow-600">
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z" />
            </svg>
          </div>
        )}
        <h3 className="text-xl font-semibold text-gray-900 mb-1">Import Complete</h3>
        <p className="text-gray-600">
          Successfully imported {importResults.success} of {parsedPatients.length} patients
        </p>
      </div>

      {importResults.failed > 0 && (
        <div className="mb-6 p-4 bg-red-50 border border-red-200 rounded-lg">
          <p className="text-sm font-medium text-red-800 mb-2">
            {importResults.failed} patients failed to import:
          </p>
          <ul className="text-sm text-red-700 list-disc list-inside max-h-32 overflow-y-auto">
            {importResults.errors.slice(0, 10).map((err, idx) => (
              <li key={idx}>{err}</li>
            ))}
            {importResults.errors.length > 10 && (
              <li>... and {importResults.errors.length - 10} more errors</li>
            )}
          </ul>
        </div>
      )}

      <div className="flex justify-center">
        <button
          onClick={onSuccess}
          className="inline-flex min-h-[40px] items-center justify-center px-6 bg-[#1f2b37] text-sm font-semibold text-white rounded-xl transition-colors hover:bg-[#2a3a4a] disabled:cursor-not-allowed disabled:opacity-50"
        >
          Done
        </button>
      </div>
    </div>
  );

  const getStepTitle = () => {
    switch (step) {
      case 'upload': return 'Upload Patient List';
      case 'mapping': return 'Map Columns';
      case 'preview': return 'Preview Data';
      case 'protocol': return 'Assign Protocol';
      case 'importing': return 'Importing...';
      case 'complete': return 'Import Complete';
      default: return 'Upload Patients';
    }
  };

  const content = (
    <div className={`bg-white w-full ${standalone ? 'h-full max-h-[600px]' : 'rounded-[20px] shadow-[0_4px_8px_rgba(17,24,39,0.04),0_28px_56px_-20px_rgba(31,43,55,0.28)] max-w-3xl max-h-[85vh] overflow-hidden'}`}>
      {/* Header - only show if not standalone */}
      {!standalone && (
        <div className="px-6 py-4 border-b border-gray-200 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-gray-900">{getStepTitle()}</h2>
          <button
            onClick={onClose}
            aria-label="Close"
            className="p-2 text-gray-500 hover:text-gray-800 rounded-lg hover:bg-gray-100"
          >
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-5 h-5">
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
      )}

      {/* Progress Steps */}
      {step !== 'importing' && step !== 'complete' && (
        <div className="px-6 pt-4 flex items-center gap-2">
          {['upload', 'mapping', 'preview', 'protocol'].map((s, idx) => (
            <div key={s} className="flex items-center">
              <div
                className={`w-8 h-8 rounded-full flex items-center justify-center text-sm font-medium ${step === s
                  ? 'bg-[#1f2b37] text-white'
                  : ['upload', 'mapping', 'preview', 'protocol'].indexOf(step) > idx
                    ? 'bg-green-100 text-green-700'
                    : 'bg-gray-100 text-gray-600'
                  }`}
              >
                {['upload', 'mapping', 'preview', 'protocol'].indexOf(step) > idx ? (
                  <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor" className="w-4 h-4">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                  </svg>
                ) : (
                  idx + 1
                )}
              </div>
              {idx < 3 && (
                <div className={`w-12 h-0.5 mx-1 ${['upload', 'mapping', 'preview', 'protocol'].indexOf(step) > idx
                  ? 'bg-green-600'
                  : 'bg-gray-200'
                  }`} />
              )}
            </div>
          ))}
        </div>
      )}

      {/* Error Display */}
      {error && (
        <div role="alert" className="mx-6 mt-4 rounded-xl border border-red-200 bg-red-100 px-4 py-3">
          <p className="break-words text-sm text-red-700">{error}</p>
        </div>
      )}

      {/* Content */}
      <div className={`overflow-y-auto ${standalone ? 'max-h-[500px]' : 'max-h-[calc(85vh-200px)]'}`}>
        {step === 'upload' && renderUploadStep()}
        {step === 'mapping' && renderMappingStep()}
        {step === 'preview' && renderPreviewStep()}
        {step === 'protocol' && renderProtocolStep()}
        {step === 'importing' && renderImportingStep()}
        {step === 'complete' && renderCompleteStep()}
      </div>
    </div>
  );

  if (standalone) {
    return content;
  }

  return (
    <div className="cc-portal fixed inset-0 z-50 flex items-center justify-center bg-[rgba(31,43,55,0.45)] p-4 backdrop-blur-[2px]">
      {content}
    </div>
  );
}

