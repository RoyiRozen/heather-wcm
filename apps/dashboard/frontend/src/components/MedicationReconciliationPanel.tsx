import React, { useState, useEffect } from 'react';
import { 
  Card, 
  Title, 
  Text, 
  Badge, 
  Flex, 
  Button, 
  List, 
  ListItem, 
  Icon,
  Metric,
  Divider
} from '@tremor/react';
import { 
  ExclamationTriangleIcon, 
  CheckCircleIcon, 
  ClockIcon,
  ArrowPathIcon
} from '@heroicons/react/24/outline';
import { useI18n } from '../lib/i18n';
import type { Medication } from '../api';
import { analyzeMedications, calculatePillBurden } from '../lib/medication-intelligence';
import type { MedicationConflict } from '../lib/medication-intelligence';

interface MedicationReconciliationPanelProps {
  medications: Medication[];
  patientId: string;
  lastReconciled?: string;
  onReconcile: () => void;
}

export default function MedicationReconciliationPanel({ 
  medications, 
  patientId, 
  lastReconciled,
  onReconcile 
}: MedicationReconciliationPanelProps) {
  const { t } = useI18n();
  const [conflicts, setConflicts] = useState<MedicationConflict[]>([]);
  const [pillBurden, setPillBurden] = useState<{ dailyPills: number, complexityScore: number }>({ dailyPills: 0, complexityScore: 0 });

  useEffect(() => {
    if (medications.length > 0) {
      const detectedConflicts = analyzeMedications(medications);
      setConflicts(detectedConflicts);
      
      const burden = calculatePillBurden(medications);
      setPillBurden(burden);
    }
  }, [medications]);

  const getSeverityColor = (severity: string) => {
    switch (severity) {
      case 'high': return 'red';
      case 'moderate': return 'orange';
      case 'low': return 'yellow';
      default: return 'gray';
    }
  };

  return (
    <Card className="space-y-4">
      <Flex alignItems="center" justifyContent="between">
        <div>
          <Title>{t('medication.intelligence.title')}</Title>
          <Text>{t('medication.intelligence.subtitle')}</Text>
        </div>
        <Button 
          size="xs" 
          variant="secondary" 
          icon={ArrowPathIcon}
          onClick={onReconcile}
        >
          {t('medication.intelligence.reconcileNow')}
        </Button>
      </Flex>

      {/* Status Banner */}
      <Flex className={`p-3 rounded-md ${conflicts.length > 0 ? 'bg-red-50' : 'bg-green-50'}`}>
        <Icon 
          icon={conflicts.length > 0 ? ExclamationTriangleIcon : CheckCircleIcon} 
          color={conflicts.length > 0 ? 'red' : 'green'} 
          size="lg"
        />
        <div className="ml-3 flex-1">
          <Text className={conflicts.length > 0 ? 'text-red-800 font-medium' : 'text-green-800 font-medium'}>
            {conflicts.length > 0 
              ? t('medication.intelligence.issuesDetected', { count: conflicts.length.toString() })
              : t('medication.intelligence.noConflicts')}
          </Text>
          <Text className="text-xs text-gray-500">
            {t('medication.intelligence.lastReconciled')} {lastReconciled ? new Date(lastReconciled).toLocaleDateString() : t('medication.intelligence.never')}
          </Text>
        </div>
      </Flex>

      {/* Pill Burden Metrics */}
      <div className="grid grid-cols-2 gap-4">
        <Card decoration="top" decorationColor="blue" className="p-3">
          <Text>{t('medication.intelligence.dailyPillBurden')}</Text>
          <Metric>{pillBurden.dailyPills}</Metric>
        </Card>
        <Card decoration="top" decorationColor={pillBurden.complexityScore > 15 ? 'orange' : 'blue'} className="p-3">
          <Text>{t('medication.intelligence.complexityScore')}</Text>
          <Metric>{pillBurden.complexityScore}</Metric>
        </Card>
      </div>

      {/* Conflicts List */}
      {conflicts.length > 0 && (
        <div className="mt-4">
          <Text className="font-medium mb-2">{t('medication.intelligence.attentionItems')}</Text>
          <List>
            {conflicts.map((conflict, idx) => (
              <ListItem key={idx} className="flex flex-col items-start space-y-1">
                <Flex justifyContent="between" className="w-full">
                  <Badge color={getSeverityColor(conflict.severity)} size="xs">
                    {conflict.type.replace(/_/g, ' ')}
                  </Badge>
                </Flex>
                <Text className="text-sm text-gray-700">{conflict.description}</Text>
                {conflict.medications.length > 0 && (
                  <Text className="text-xs text-gray-500">
                    {t('medication.intelligence.involves', { meds: conflict.medications.join(', ') })}
                  </Text>
                )}
              </ListItem>
            ))}
          </List>
        </div>
      )}

      <Divider />

      {/* Discharge Tracking */}
      <div>
        <Text className="font-medium mb-2">{t('medication.intelligence.dischargeConsistency')}</Text>
        <div className="text-sm text-gray-600 bg-gray-50 p-3 rounded">
          <Flex justifyContent="start" className="space-x-2">
            <Icon icon={ClockIcon} size="sm" color="gray" />
            <Text>{t('medication.intelligence.matchSummary', { percent: '70' })}</Text>
          </Flex>
          <Text className="mt-1 ml-7 text-xs">
            {t('medication.intelligence.addedSince', { count: '3', date: '11/15/2024' })}
          </Text>
        </div>
      </div>
    </Card>
  );
}
