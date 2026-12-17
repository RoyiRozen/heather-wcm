import React, { useState } from 'react';
import { Card, Title, Text, Button, ProgressBar, Badge, Flex, List, ListItem, Icon } from '@tremor/react';
import { 
  ShieldCheckIcon, 
  ChatBubbleLeftRightIcon, 
  PhoneIcon, 
  UserIcon 
} from '@heroicons/react/24/outline';
import { api } from '../api';
import { sendMessageToPatient } from '../api';

interface PatientOnboardingProps {
  patientId: string;
  currentStatus: string; // 'not_started' | 'intro_sent' | 'sms_only' | 'calls_enabled' | 'fully_onboarded'
  trustLevel: number; // 0-100
  cmName: string;
}

export default function PatientOnboarding({ 
  patientId, 
  currentStatus, 
  trustLevel, 
  cmName 
}: PatientOnboardingProps) {
  const [status, setStatus] = useState(currentStatus);
  const [loading, setLoading] = useState(false);

  const handleSendIntro = async () => {
    setLoading(true);
    try {
      // Send intro SMS via API
      await sendMessageToPatient(
        patientId,
        `Hi, this is ${cmName}. I'm adding you to our AI care assistant to help us stay in touch. You'll get a text before any calls. It's safe to answer.`,
        cmName
      );
      setStatus('intro_sent');
      // Update status in DB
      // await api.updateOnboardingStatus(patientId, 'intro_sent'); 
    } catch (error) {
      console.error('Failed to send intro', error);
    } finally {
      setLoading(false);
    }
  };

  const getStepStatus = (step: string) => {
    const steps = ['not_started', 'intro_sent', 'sms_only', 'calls_enabled', 'fully_onboarded'];
    const currentIndex = steps.indexOf(status);
    const stepIndex = steps.indexOf(step);
    return currentIndex >= stepIndex ? 'completed' : 'pending';
  };

  return (
    <Card>
      <Flex justifyContent="between" alignItems="center" className="mb-4">
        <div>
          <Title>Trust & Onboarding</Title>
          <Text>Manage AI adoption and trust building</Text>
        </div>
        <Badge color={trustLevel > 70 ? 'green' : trustLevel > 40 ? 'yellow' : 'red'}>
          Trust Score: {trustLevel}/100
        </Badge>
      </Flex>

      <div className="mb-6">
        <Text className="mb-2">Onboarding Progress</Text>
        <ProgressBar value={(['not_started', 'intro_sent', 'sms_only', 'calls_enabled', 'fully_onboarded'].indexOf(status) + 1) * 20} color="blue" />
      </div>

      <List>
        <ListItem>
          <div className="flex items-center space-x-4">
            <div className={`p-2 rounded-full ${getStepStatus('intro_sent') === 'completed' ? 'bg-green-100' : 'bg-gray-100'}`}>
              <Icon 
                icon={UserIcon} 
                color={getStepStatus('intro_sent') === 'completed' ? 'green' : 'gray'} 
                size="md" 
              />
            </div>
            <div>
              <Text className="font-medium">1. CM Personal Introduction</Text>
              <Text className="text-xs text-gray-500">Send trusted SMS from Case Manager</Text>
            </div>
          </div>
          {status === 'not_started' && (
            <Button size="xs" onClick={handleSendIntro} loading={loading}>
              Send Intro
            </Button>
          )}
          {getStepStatus('intro_sent') === 'completed' && (
            <Icon icon={ShieldCheckIcon} color="green" size="sm" />
          )}
        </ListItem>

        <ListItem>
          <div className="flex items-center space-x-4">
            <div className={`p-2 rounded-full ${getStepStatus('sms_only') === 'completed' ? 'bg-green-100' : 'bg-gray-100'}`}>
              <Icon 
                icon={ChatBubbleLeftRightIcon} 
                color={getStepStatus('sms_only') === 'completed' ? 'green' : 'gray'} 
                size="md" 
              />
            </div>
            <div>
              <Text className="font-medium">2. SMS-Only Interaction</Text>
              <Text className="text-xs text-gray-500">Week 1: Text-based check-ins only</Text>
            </div>
          </div>
        </ListItem>

        <ListItem>
          <div className="flex items-center space-x-4">
            <div className={`p-2 rounded-full ${getStepStatus('calls_enabled') === 'completed' ? 'bg-green-100' : 'bg-gray-100'}`}>
              <Icon 
                icon={PhoneIcon} 
                color={getStepStatus('calls_enabled') === 'completed' ? 'green' : 'gray'} 
                size="md" 
              />
            </div>
            <div>
              <Text className="font-medium">3. Voice Calls Enabled</Text>
              <Text className="text-xs text-gray-500">Week 2+: Pre-announced confirmation calls</Text>
            </div>
          </div>
        </ListItem>
      </List>

      <div className="mt-4 p-3 bg-gray-50 rounded text-sm text-gray-600 border border-gray-200">
        <Flex alignItems="start">
          <Icon icon={ShieldCheckIcon} size="sm" color="blue" className="mr-2 mt-0.5" />
          <div>
            <Text className="font-medium text-blue-800">Anti-Scam Protection Active</Text>
            <Text className="text-xs mt-1">
              • All calls preceded by SMS notification (5 min warning)<br/>
              • AI identifies by name & references Case Manager<br/>
              • Never asks for sensitive personal info
            </Text>
          </div>
        </Flex>
      </div>
    </Card>
  );
}

