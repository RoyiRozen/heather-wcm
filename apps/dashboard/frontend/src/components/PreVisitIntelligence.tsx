import React from 'react';
import { Card, Title, Text, List, ListItem, Badge, Flex, Icon } from '@tremor/react';
import { 
  ClipboardDocumentCheckIcon, 
  ExclamationTriangleIcon, 
  ChatBubbleLeftRightIcon 
} from '@heroicons/react/24/outline';

interface PreVisitIntelligenceProps {
  patientId: string;
  appointmentId?: string;
}

export default function PreVisitIntelligence({ patientId, appointmentId }: PreVisitIntelligenceProps) {
  // Mock data - in real implementation, fetch from API
  const data = {
    concerns: ['Shortness of breath at night', 'Confusion about new medication'],
    symptoms: ['Mild ankle swelling', 'Fatigue'],
    adherence: '85% (Missed 2 doses of Lasix)',
    socialFlags: [' mentioned trouble getting to pharmacy'],
    suggestedFocus: 'Medication Education & Symptom Management'
  };

  return (
    <Card className="mt-4 bg-blue-50 border-l-4 border-blue-500">
      <Flex alignItems="start">
        <Icon icon={ClipboardDocumentCheckIcon} size="lg" color="blue" className="mr-4" />
        <div className="w-full">
          <Title className="text-blue-900">Pre-Visit Intelligence Brief</Title>
          <Text className="text-blue-700 mb-4">AI-gathered insights for tomorrow's visit</Text>
          
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <Card className="bg-white shadow-sm">
              <Text className="font-medium mb-2 flex items-center">
                <ChatBubbleLeftRightIcon className="w-4 h-4 mr-1" />
                Patient Stated Concerns
              </Text>
              <List>
                {data.concerns.map((concern, idx) => (
                  <ListItem key={idx}>
                    <Text>{concern}</Text>
                  </ListItem>
                ))}
              </List>
            </Card>

            <Card className="bg-white shadow-sm">
              <Text className="font-medium mb-2 flex items-center">
                <ExclamationTriangleIcon className="w-4 h-4 mr-1 text-orange-500" />
                Clinical Flags
              </Text>
              <div className="space-y-2">
                <div>
                  <Text className="text-xs text-gray-500">Symptoms</Text>
                  <div className="flex flex-wrap gap-1 mt-1">
                    {data.symptoms.map((s, idx) => (
                      <Badge key={idx} color="orange" size="xs">{s}</Badge>
                    ))}
                  </div>
                </div>
                <div>
                  <Text className="text-xs text-gray-500">Adherence</Text>
                  <Text className="text-sm font-medium text-red-600">{data.adherence}</Text>
                </div>
              </div>
            </Card>
          </div>

          <div className="mt-4 p-3 bg-white rounded border border-blue-200">
            <Text className="font-bold text-blue-800">Suggested Visit Focus:</Text>
            <Text className="text-blue-900">{data.suggestedFocus}</Text>
          </div>
        </div>
      </Flex>
    </Card>
  );
}

