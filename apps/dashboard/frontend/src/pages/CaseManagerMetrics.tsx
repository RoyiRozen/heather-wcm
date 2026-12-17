import React from 'react';
import { Card, Title, Text, Metric, Grid, Flex, ProgressBar, Icon } from '@tremor/react';
import { 
  ClockIcon, 
  PhoneArrowUpRightIcon, 
  ClipboardDocumentCheckIcon, 
  UserGroupIcon 
} from '@heroicons/react/24/outline';
import GlobalNavBar from '../components/GlobalNavBar';
import TopBar from '../components/TopBar';
import { useI18n } from '../lib/i18n';

export default function CaseManagerMetrics() {
  const { t } = useI18n();

  // Mock Data
  const metrics = {
    callsAutomated: 145,
    hoursSaved: 12.5,
    clinicalFlagsCaptured: 28,
    adherenceImprovement: 15, // percentage
    patientSatisfaction: 88, // percentage
    routineCallsOffloaded: 65 // percentage
  };

  return (
    <div className="min-h-screen">
      <GlobalNavBar />
      <div className="flex-1">
        <TopBar />
        <main className="p-6 max-w-7xl mx-auto">
          <div className="mb-6">
            <Title className="text-2xl">Case Manager AI Impact</Title>
            <Text>Metrics on workload offloading and clinical value</Text>
          </div>

          {/* Key Impact Metrics */}
          <Grid numItems={1} numItemsSm={2} numItemsLg={4} className="gap-6 mb-6">
            <Card decoration="top" decorationColor="blue">
              <Flex justifyContent="start" className="space-x-4">
                <Icon icon={ClockIcon} size="lg" color="blue" />
                <div>
                  <Text>Hours Saved (This Month)</Text>
                  <Metric>{metrics.hoursSaved} hrs</Metric>
                </div>
              </Flex>
            </Card>
            <Card decoration="top" decorationColor="green">
              <Flex justifyContent="start" className="space-x-4">
                <Icon icon={PhoneArrowUpRightIcon} size="lg" color="green" />
                <div>
                  <Text>Calls Automated</Text>
                  <Metric>{metrics.callsAutomated}</Metric>
                </div>
              </Flex>
            </Card>
            <Card decoration="top" decorationColor="orange">
              <Flex justifyContent="start" className="space-x-4">
                <Icon icon={ClipboardDocumentCheckIcon} size="lg" color="orange" />
                <div>
                  <Text>Clinical Flags Caught</Text>
                  <Metric>{metrics.clinicalFlagsCaptured}</Metric>
                </div>
              </Flex>
            </Card>
            <Card decoration="top" decorationColor="purple">
              <Flex justifyContent="start" className="space-x-4">
                <Icon icon={UserGroupIcon} size="lg" color="purple" />
                <div>
                  <Text>Patient Satisfaction</Text>
                  <Metric>{metrics.patientSatisfaction}%</Metric>
                </div>
              </Flex>
            </Card>
          </Grid>

          {/* Detailed Performance */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <Card>
              <Title>Routine Call Offloading</Title>
              <Text className="mb-4">Percentage of routine confirmations handled by AI</Text>
              <Flex className="mt-4">
                <Text>{metrics.routineCallsOffloaded}% Automated</Text>
                <Text>Goal: 70%</Text>
              </Flex>
              <ProgressBar value={metrics.routineCallsOffloaded} color="blue" className="mt-2" />
              <Text className="text-sm text-gray-500 mt-4">
                Includes appointment confirmations, lab coordination, and med checks.
              </Text>
            </Card>

            <Card>
              <Title>Medication Adherence Impact</Title>
              <Text className="mb-4">Improvement in adherence rates since AI implementation</Text>
              <Flex className="mt-4">
                <Text>+{metrics.adherenceImprovement}% Improvement</Text>
                <Text>Target: +20%</Text>
              </Flex>
              <ProgressBar value={(metrics.adherenceImprovement / 20) * 100} color="green" className="mt-2" />
              <Text className="text-sm text-gray-500 mt-4">
                Based on pharmacy refill data and patient self-reports.
              </Text>
            </Card>
          </div>
        </main>
      </div>
    </div>
  );
}

