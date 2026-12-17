import React, { useState, useEffect } from 'react';
import { api } from '../api';
import type { Appointment } from '../api';
import { 
  Card, 
  Title, 
  Text, 
  Button, 
  Badge,
  Flex,
  List,
  ListItem,
  Icon
} from '@tremor/react';
import { 
  CalendarIcon, 
  ClockIcon, 
  CheckCircleIcon, 
  ExclamationCircleIcon,
  PlusIcon 
} from '@heroicons/react/24/outline';

interface AppointmentManagerProps {
  patientId: string;
}

export default function AppointmentManager({ patientId }: AppointmentManagerProps) {
  const [appointments, setAppointments] = useState<Appointment[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    loadAppointments();
  }, [patientId]);

  const loadAppointments = async () => {
    try {
      const data = await api.getAppointments(patientId);
      setAppointments(data);
    } catch (error) {
      console.error('Failed to load appointments', error);
    } finally {
      setLoading(false);
    }
  };

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'confirmed': return 'green';
      case 'scheduled': return 'blue';
      case 'reschedule_needed': return 'red';
      case 'completed': return 'gray';
      default: return 'gray';
    }
  };

  return (
    <Card>
      <Flex alignItems="center" justifyContent="between" className="mb-4">
        <div>
          <Title>Appointments</Title>
          <Text>Manage and confirm upcoming visits</Text>
        </div>
        <Button size="xs" icon={PlusIcon} variant="secondary">
          Add Appointment
        </Button>
      </Flex>

      {loading ? (
        <div className="text-center py-8">
          <div className="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-gray-900"></div>
        </div>
      ) : appointments.length > 0 ? (
        <List>
          {appointments.map((apt) => (
            <ListItem key={apt.id}>
              <div className="flex items-start space-x-4">
                <div className="bg-blue-50 p-2 rounded-lg">
                  <Icon icon={CalendarIcon} color="blue" size="md" />
                </div>
                <div>
                  <Text className="font-medium text-gray-900">{apt.appointmentType}</Text>
                  <div className="flex items-center space-x-2 mt-1">
                    <Icon icon={ClockIcon} size="xs" color="gray" />
                    <Text className="text-xs">
                      {new Date(apt.appointmentDate).toLocaleString()}
                    </Text>
                  </div>
                  <Text className="text-xs text-gray-500 mt-1">
                    {apt.provider} • {apt.location}
                  </Text>
                </div>
              </div>
              <div className="flex flex-col items-end space-y-2">
                <Badge color={getStatusColor(apt.status || 'scheduled')} size="xs">
                  {apt.status}
                </Badge>
                {apt.confirmationStatus === 'pending' && (
                  <Text className="text-xs text-orange-600 flex items-center">
                    <ExclamationCircleIcon className="w-3 h-3 mr-1" />
                    Confirmation Pending
                  </Text>
                )}
                {apt.confirmationStatus === 'confirmed_by_ai' && (
                  <Text className="text-xs text-green-600 flex items-center">
                    <CheckCircleIcon className="w-3 h-3 mr-1" />
                    Confirmed by AI
                  </Text>
                )}
              </div>
            </ListItem>
          ))}
        </List>
      ) : (
        <div className="text-center py-8 bg-gray-50 rounded-lg border border-dashed border-gray-300">
          <Text>No upcoming appointments scheduled</Text>
          <Button 
            size="xs" 
            variant="light" 
            className="mt-2"
          >
            Schedule New
          </Button>
        </div>
      )}
    </Card>
  );
}

