import React from 'react';
import { Card, Title, Text, Flex, Badge, Icon, Divider } from '@tremor/react';
import { 
  ChatBubbleLeftRightIcon, 
  PhoneIcon, 
  ExclamationCircleIcon,
  CheckCircleIcon
} from '@heroicons/react/24/outline';

interface AIInteraction {
  id: string;
  type: string; // 'med_check', 'appointment_confirm', etc.
  channel: 'voice' | 'sms';
  status: string;
  summary: string;
  timestamp: string;
  clinicalFlags?: Record<string, string[]>;
}

interface AIInteractionSummaryProps {
  interactions: AIInteraction[];
}

export default function AIInteractionSummary({ interactions }: AIInteractionSummaryProps) {
  
  const getStatusColor = (status: string) => {
    switch (status) {
      case 'completed': return 'green';
      case 'escalated': return 'red';
      case 'failed': return 'orange';
      default: return 'gray';
    }
  };

  const getTypeLabel = (type: string) => {
    return type.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
  };

  return (
    <Card>
      <Title>AI Interaction History</Title>
      <Text>Recent automated check-ins and calls</Text>
      
      <div className="mt-6 space-y-4">
        {interactions.length > 0 ? (
          interactions.map((interaction) => (
            <div key={interaction.id} className="flex flex-col p-4 bg-gray-50 rounded-lg border border-gray-200">
              <Flex justifyContent="between" alignItems="center" className="mb-2">
                <div className="flex items-center space-x-3">
                  <div className={`p-2 rounded-full bg-white border border-gray-200`}>
                    <Icon 
                      icon={interaction.channel === 'voice' ? PhoneIcon : ChatBubbleLeftRightIcon} 
                      size="sm" 
                      color="gray" 
                    />
                  </div>
                  <div>
                    <Text className="font-medium text-gray-900">{getTypeLabel(interaction.type)}</Text>
                    <Text className="text-xs text-gray-500">{new Date(interaction.timestamp).toLocaleString()}</Text>
                  </div>
                </div>
                <Badge color={getStatusColor(interaction.status)} size="xs">
                  {interaction.status}
                </Badge>
              </Flex>
              
              <Text className="text-sm text-gray-700 mt-2 pl-11">
                {interaction.summary || "No summary available."}
              </Text>

              {/* Clinical Flags display */}
              {interaction.clinicalFlags && Object.keys(interaction.clinicalFlags).length > 0 && (
                <div className="mt-3 ml-11">
                  <Flex justifyContent="start" className="space-x-2">
                    {Object.entries(interaction.clinicalFlags).map(([category, flags]) => (
                      <Badge key={category} color="orange" size="xs" icon={ExclamationCircleIcon}>
                        {category}: {flags.length}
                      </Badge>
                    ))}
                  </Flex>
                </div>
              )}
            </div>
          ))
        ) : (
          <Text className="text-center py-4 italic text-gray-500">No recent AI interactions recorded.</Text>
        )}
      </div>
    </Card>
  );
}

