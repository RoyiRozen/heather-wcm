/**
 * Lightweight i18n utility for language switching
 */

import { useState, useEffect } from 'react';

export type Language = 'en' | 'es';

const translations: Record<Language, Record<string, string>> = {
  en: {
    // Navigation
    'nav.dashboard': 'Dashboard',
    'nav.myPatients': 'My Patients',
    'nav.patients': 'Patients',
    'nav.escalations': 'Escalations',
    'nav.calendar': 'Calendar',
    'nav.labs': 'Labs',
    'nav.evals': 'Evals',
    'nav.admin': 'Admin',
    'nav.analytics': 'Analytics',
    'nav.playground': 'Playground',
    'nav.uploadCase': 'Upload Case',
    'nav.uploadPatients': 'Upload Patients',
    'nav.back': 'Back',

    // Playground
    'playground.title': 'AI Care Playground',
    'playground.subtitle': 'Test voice and text interactions with simulated patients',
    'playground.interactionMode': 'Interaction Mode',
    'playground.textMode': 'Text',
    'playground.voiceMode': 'Voice',
    'playground.textModeDesc': 'Text-only conversation. Type messages and receive text responses.',
    'playground.voiceModeDesc': 'Voice-enabled. Speak or type, and hear AI responses with text transcripts.',
    'playground.voiceNotAvailable': 'Voice mode not available (WebSocket unavailable)',
    'playground.voiceTypePlaceholder': 'Type or use the microphone to speak...',
    'playground.listening': 'Listening...',
    'playground.startRecording': 'Start recording',
    'playground.stopRecording': 'Stop',
    'playground.voiceEnabled': 'Voice On',
    'playground.simulatePatient': 'Simulate Patient',
    'playground.selectPatient': '( Select a Patient )',
    'playground.startSession': 'Start Session',
    'playground.sessionActive': 'Session Active',
    'playground.endSession': 'End Session',
    'playground.selectContext': 'Select a patient to load their medical context and profile into the AI model.',
    'playground.selectPrompt': 'Select a patient and click "Start Session" to begin testing.',
    'playground.sessionStarted': 'Session Started',
    'playground.sessionIntro': 'Type a message or use voice to begin.',
    'playground.typePlaceholder': 'Type your question here...',
    'playground.poweredBy': 'Powered by OpenAI Realtime API • Privacy Protected',
    'playground.micAccess': 'Could not access microphone. Please allow permissions.',
    'playground.serverError': 'Server error occurred',

    // Profile
    'profile.signOut': 'Sign out',
    'profile.switchAccount': 'Switch account',
    'profile.login': 'Login',
    'profile.adminDashboard': 'Admin Dashboard',

    // Admin Dashboard
    'admin.title': 'Admin Dashboard',
    'admin.subtitle': 'Manage users and view session transcripts',
    'admin.registeredUsers': 'Registered Users',
    'admin.searchUsers': 'Search users by name or email...',
    'admin.user': 'User',
    'admin.role': 'Role',
    'admin.lastActive': 'Last Active',
    'admin.joined': 'Joined',
    'admin.actions': 'Actions',
    'admin.viewSessions': 'View Sessions',
    'admin.noUsers': 'No users registered yet',
    'admin.noUsersFound': 'No users found matching your search',
    'admin.backToUsers': 'Back to Users',
    'admin.memberSince': 'Member Since',
    'admin.lastLogin': 'Last Login',
    'admin.totalSessions': 'Total Sessions',
    'admin.sessionHistory': 'Session History',
    'admin.noSessions': 'No sessions found for this user',
    'admin.sessionTranscript': 'Session Transcript',
    'admin.conversationLog': 'Conversation Log',
    'admin.noMessages': 'No messages in this session',
    'admin.userInput': 'User Input',
    'admin.aiOutput': 'AI Response',
    'admin.changeRole': 'Change Role',
    'admin.changeRoleFor': 'Change role for',
    'admin.selectNewRole': 'Select new role',
    'admin.userRoleDesc': 'Standard access to dashboard features',
    'admin.adminRoleDesc': 'Full access including user management',
    'admin.currentRole': 'Current',
    'common.cancel': 'Cancel',

    // Language
    'language.english': 'English',
    'language.spanish': 'Español',
    'language.en': 'English',
    'language.es': 'Spanish',

    // Common
    'common.loading': 'Loading...',
    'common.error': 'Error',
    'common.retry': 'Retry',
    'common.noData': 'No data available',
    'common.active': 'Active',
    'common.inactive': 'Inactive',
    'common.name': 'Name',
    'common.phone': 'Phone',
    'common.language': 'Language',
    'common.status': 'Status',
    'common.created': 'Created',
    'common.lastContact': 'Last Contact',
    'common.viewPatient': 'View Patient',

    // Patients Page
    'patients.title': 'Patients',
    'patients.subtitle': 'Manage patient information and initiate AI-driven interactions',
    'patients.search': 'Search patients...',
    'patients.searchLabel': 'Search',
    'patients.addPatient': 'Add Patient',
    'patients.filter.condition': 'Condition',
    'patients.filter.language': 'Language',
    'patients.filter.status': 'Status',
    'patients.filter.all': 'All',
    'patients.viewTranscripts': 'View Transcripts',
    'patients.viewLogs': 'View Message Logs',
    'patients.startCall': 'Start Call',
    'patients.sendMessage': 'Send Message',

    // Patient Detail Page
    'patient.notFound': 'Patient not found',
    'patient.loading': 'Loading patient...',
    'patient.failedLoad': 'Failed to load patient data',
    'patient.unnamed': 'Unnamed Patient',
    'patient.tabs.overview': 'Summary',
    'patient.tabs.transcripts': 'Conversations',
    'patient.tabs.logs': 'Logs',
    'patient.tabs.medications': 'Medications',
    'patient.section.diseaseEpisode': 'Disease Episode',
    'patient.section.patientInfo': 'Patient Information',
    'patient.section.timeline': 'Timeline',
    'patient.section.medicationStatus': 'Medication Status',
    'patient.section.currentMedications': 'Current Medications',
    'patient.medications.empty': 'No medications recorded.',
    'patient.medications.startReconciliation': 'Start Reconciliation',
    'patient.medications.adherence': '% Adherence',

    // Medication Intelligence
    'medication.intelligence.title': 'Medication Intelligence',
    'medication.intelligence.subtitle': 'AI-powered reconciliation & safety check',
    'medication.intelligence.reconcileNow': 'Reconcile Now',
    'medication.intelligence.issuesDetected': '{count} Potential Issues Detected',
    'medication.intelligence.noConflicts': 'No Conflicts Detected',
    'medication.intelligence.lastReconciled': 'Last reconciled:',
    'medication.intelligence.never': 'Never',
    'medication.intelligence.dailyPillBurden': 'Daily Pill Burden',
    'medication.intelligence.complexityScore': 'Complexity Score',
    'medication.intelligence.attentionItems': 'Attention Items',
    'medication.intelligence.dischargeConsistency': 'Discharge Consistency',
    'medication.intelligence.matchSummary': '{percent}% of medications match discharge summary',
    'medication.intelligence.addedSince': '{count} new medications added since discharge on {date}',
    'medication.intelligence.involves': 'Involves: {meds}',

    'patient.transcripts.title': 'Message Transcripts',
    'patient.transcripts.empty': 'No transcripts available',
    'patient.transcripts.inbound': 'Patient',
    'patient.transcripts.outbound': 'Outbound',
    'patient.logs.title': 'System Logs',
    'patient.logs.empty': 'No system logs available',

    // Care Notes
    'patient.tabs.careNotes': 'Care Notes',
    'patient.careNotes.title': 'Care Management Notes',
    'patient.careNotes.empty': 'No care notes available',
    'patient.careNotes.emptyDescription': 'Care notes are automatically generated after conversations end.',
    'patient.careNotes.generateNote': 'Generate Note',
    'patient.careNotes.generating': 'Generating...',

    // Analytics
    'analytics.title': 'Analytics Dashboard',
    'analytics.subtitle': 'Comprehensive monitoring and insights for patient care management',
    'analytics.timeRange': 'Time Range:',
    'analytics.range.7d': 'Last 7 Days',
    'analytics.range.30d': 'Last 30 Days',
    'analytics.range.all': 'All Time',
    'analytics.totalPatients': 'Total Patients',
    'analytics.activeInSystem': 'Active in system',
    'analytics.totalMessages': 'Total Messages',
    'analytics.allConversations': 'All conversations',
    'analytics.totalEscalations': 'Total Escalations',
    'analytics.allAlerts': 'All alerts',
    'analytics.unreviewed': 'Unreviewed',
    'analytics.needsAttention': 'Needs attention',
    'analytics.atRisk': 'At-Risk Patients Monitor',
    'analytics.noAtRisk': '✅ No patients requiring immediate attention',
    'analytics.unreviewedEscalations': 'unreviewed escalation(s)',
    'analytics.byLevel': 'Escalations by Level',
    'analytics.level.emergency': 'Emergency',
    'analytics.level.urgent': 'Urgent',
    'analytics.level.moderate': 'Moderate',
    'analytics.byStatus': 'Escalations by Status',
    'analytics.status.unreviewed': 'Unreviewed',
    'analytics.status.reviewed': 'Reviewed',
    'analytics.status.resolved': 'Resolved',
    'analytics.trend': 'Escalation Trend',
    'analytics.showing': 'Showing',
    'analytics.messageActivity': 'Message Activity',
    'analytics.inbound': 'Inbound Messages',
    'analytics.fromPatients': 'From patients',
    'analytics.outbound': 'Outbound Messages',
    'analytics.toPatients': 'To patients',
    'analytics.recentEscalations': 'Recent Escalations (24h)',
    'analytics.noRecentEscalations': 'No escalations in the last 24 hours',
    'analytics.escalationTriggered': 'Escalation triggered',
    'analytics.loading': 'Loading analytics...',

    // Message Action
    'message.startOutreach': 'Start Autonomous Outreach',
    'message.confirm': 'The AI agent will send an approved initial message to {name} and continue the conversation automatically.',
    'message.cancel': 'Cancel',
    'message.start': 'Start Outreach',
    'message.agentActive': 'Agent Active',
    'message.viewFullLog': 'View full log',

    // Patient App
    'patientApp.title': 'HF Care Companion',
    'patientApp.subtitle': 'Your Heart Health Partner',
    'patientApp.placeholder': 'Type your message...',
    'patientApp.send': 'Send',
    'patientApp.largeText': 'Large Text',
    'patientApp.welcome': 'Welcome!',
    'patientApp.intro': "I'm your AI Care Companion. How are you feeling today?",
    'patientApp.disclaimer': 'This AI assistant provides general health information. Contact 911 for emergencies.',
    'patientApp.noPatientId': '⚠️ No patient ID provided',
    'patientApp.accessFromDashboard': 'Please access this page from the dashboard',
  },
  es: {
    // Navigation
    'nav.dashboard': 'Tablero',
    'nav.myPatients': 'Mis Pacientes',

    'nav.patients': 'Pacientes',
    'nav.escalations': 'Escalaciones',
    'nav.calendar': 'Calendario',
    'nav.labs': 'Laboratorios',
    'nav.evals': 'Evaluaciones',
    'nav.admin': 'Admin',
    'nav.analytics': 'Análisis',
    'nav.playground': 'Zona de Pruebas',
    'nav.uploadCase': 'Subir Caso',
    'nav.uploadPatients': 'Subir Pacientes',
    'nav.back': 'Atrás',

    // Playground
    'playground.title': 'Zona de Pruebas de Cuidado IA',
    'playground.subtitle': 'Pruebe interacciones de voz y texto con pacientes simulados',
    'playground.interactionMode': 'Modo de Interacción',
    'playground.textMode': 'Texto',
    'playground.voiceMode': 'Voz',
    'playground.textModeDesc': 'Conversación solo de texto. Escriba mensajes y reciba respuestas de texto.',
    'playground.voiceModeDesc': 'Habilitado para voz. Hable o escriba, y escuche las respuestas de IA con transcripciones.',
    'playground.voiceNotAvailable': 'Modo de voz no disponible (WebSocket no disponible)',
    'playground.voiceTypePlaceholder': 'Escriba o use el micrófono para hablar...',
    'playground.listening': 'Escuchando...',
    'playground.startRecording': 'Iniciar grabación',
    'playground.stopRecording': 'Detener',
    'playground.voiceEnabled': 'Voz Activa',
    'playground.simulatePatient': 'Simular Paciente',
    'playground.selectPatient': '( Seleccionar un Paciente )',
    'playground.startSession': 'Iniciar Sesión',
    'playground.sessionActive': 'Sesión Activa',
    'playground.endSession': 'Finalizar Sesión',
    'playground.selectContext': 'Seleccione un paciente para cargar su contexto médico y perfil en el modelo de IA.',
    'playground.selectPrompt': 'Seleccione un paciente y haga clic en "Iniciar Sesión" para comenzar la prueba.',
    'playground.sessionStarted': 'Sesión Iniciada',
    'playground.sessionIntro': 'Escriba un mensaje o use su voz para comenzar.',
    'playground.typePlaceholder': 'Escriba su pregunta aquí...',
    'playground.poweredBy': 'Impulsado por OpenAI Realtime API • Privacidad Protegida',
    'playground.micAccess': 'No se pudo acceder al micrófono. Por favor, permita los permisos.',
    'playground.serverError': 'Ocurrió un error en el servidor',

    // Profile
    'profile.signOut': 'Cerrar sesión',
    'profile.switchAccount': 'Cambiar cuenta',
    'profile.login': 'Iniciar sesión',
    'profile.adminDashboard': 'Panel de Administración',

    // Admin Dashboard
    'admin.title': 'Panel de Administración',
    'admin.subtitle': 'Administrar usuarios y ver transcripciones de sesiones',
    'admin.registeredUsers': 'Usuarios Registrados',
    'admin.searchUsers': 'Buscar usuarios por nombre o correo...',
    'admin.user': 'Usuario',
    'admin.role': 'Rol',
    'admin.lastActive': 'Última Actividad',
    'admin.joined': 'Registro',
    'admin.actions': 'Acciones',
    'admin.viewSessions': 'Ver Sesiones',
    'admin.noUsers': 'No hay usuarios registrados todavía',
    'admin.noUsersFound': 'No se encontraron usuarios que coincidan con su búsqueda',
    'admin.backToUsers': 'Volver a Usuarios',
    'admin.memberSince': 'Miembro Desde',
    'admin.lastLogin': 'Último Inicio de Sesión',
    'admin.totalSessions': 'Total de Sesiones',
    'admin.sessionHistory': 'Historial de Sesiones',
    'admin.noSessions': 'No se encontraron sesiones para este usuario',
    'admin.sessionTranscript': 'Transcripción de Sesión',
    'admin.conversationLog': 'Registro de Conversación',
    'admin.noMessages': 'No hay mensajes en esta sesión',
    'admin.userInput': 'Entrada del Usuario',
    'admin.aiOutput': 'Respuesta de IA',
    'admin.changeRole': 'Cambiar Rol',
    'admin.changeRoleFor': 'Cambiar rol para',
    'admin.selectNewRole': 'Seleccionar nuevo rol',
    'admin.userRoleDesc': 'Acceso estándar a las funciones del panel',
    'admin.adminRoleDesc': 'Acceso completo incluyendo gestión de usuarios',
    'admin.currentRole': 'Actual',
    'common.cancel': 'Cancelar',

    // Language
    'language.english': 'English',
    'language.spanish': 'Español',
    'language.en': 'Inglés',
    'language.es': 'Español',

    // Common
    'common.loading': 'Cargando...',
    'common.error': 'Error',
    'common.retry': 'Reintentar',
    'common.noData': 'No hay datos disponibles',
    'common.active': 'Activo',
    'common.inactive': 'Inactivo',
    'common.name': 'Nombre',
    'common.phone': 'Teléfono',
    'common.language': 'Idioma',
    'common.status': 'Estado',
    'common.created': 'Creado',
    'common.lastContact': 'Último Contacto',
    'common.viewPatient': 'Ver Paciente',

    // Patients Page
    'patients.title': 'Pacientes',
    'patients.subtitle': 'Administre la información del paciente e inicie interacciones impulsadas por IA',
    'patients.search': 'Buscar pacientes...',
    'patients.searchLabel': 'Buscar',
    'patients.addPatient': 'Añadir Paciente',
    'patients.filter.condition': 'Condición',
    'patients.filter.language': 'Idioma',
    'patients.filter.status': 'Estado',
    'patients.filter.all': 'Todos',
    'patients.viewTranscripts': 'Ver Transcripciones',
    'patients.viewLogs': 'Ver Registros de Mensajes',
    'patients.startCall': 'Iniciar Llamada',
    'patients.sendMessage': 'Enviar Mensaje',

    // Patient Detail Page
    'patient.unnamed': 'Paciente sin nombre',
    'patient.notFound': 'Paciente no encontrado',
    'patient.loading': 'Cargando paciente...',
    'patient.failedLoad': 'Error al cargar datos del paciente',
    'patient.tabs.overview': 'Resumen',
    'patient.tabs.transcripts': 'Conversaciones',
    'patient.tabs.logs': 'Registros',
    'patient.tabs.medications': 'Medicamentos',
    'patient.section.diseaseEpisode': 'Episodio de Enfermedad',
    'patient.section.patientInfo': 'Información del Paciente',
    'patient.section.timeline': 'Línea de Tiempo',
    'patient.section.medicationStatus': 'Estado de Medicación',
    'patient.section.currentMedications': 'Medicamentos Actuales',
    'patient.medications.empty': 'No hay medicamentos registrados.',
    'patient.medications.startReconciliation': 'Iniciar Reconciliación',
    'patient.medications.adherence': '% Adherencia',

    // Medication Intelligence
    'medication.intelligence.title': 'Inteligencia de Medicación',
    'medication.intelligence.subtitle': 'Reconciliación y control de seguridad con IA',
    'medication.intelligence.reconcileNow': 'Reconciliar Ahora',
    'medication.intelligence.issuesDetected': '{count} Problemas Potenciales Detectados',
    'medication.intelligence.noConflicts': 'No se detectaron conflictos',
    'medication.intelligence.lastReconciled': 'Última reconciliación:',
    'medication.intelligence.never': 'Nunca',
    'medication.intelligence.dailyPillBurden': 'Carga Diaria de Pastillas',
    'medication.intelligence.complexityScore': 'Puntaje de Complejidad',
    'medication.intelligence.attentionItems': 'Elementos de Atención',
    'medication.intelligence.dischargeConsistency': 'Consistencia de Alta',
    'medication.intelligence.matchSummary': '{percent}% de medicamentos coinciden con el resumen de alta',
    'medication.intelligence.addedSince': '{count} nuevos medicamentos agregados desde el alta el {date}',
    'medication.intelligence.involves': 'Involucra: {meds}',

    'patient.transcripts.title': 'Transcripciones de Mensajes',
    'patient.transcripts.empty': 'No hay transcripciones disponibles',
    'patient.transcripts.inbound': 'Paciente',
    'patient.transcripts.outbound': 'Saliente',
    'patient.logs.title': 'Registros del Sistema',
    'patient.logs.empty': 'No hay registros del sistema disponibles',

    // Care Notes
    'patient.tabs.careNotes': 'Notas de Cuidado',
    'patient.careNotes.title': 'Notas de Gestión de Cuidado',
    'patient.careNotes.empty': 'No hay notas de cuidado disponibles',
    'patient.careNotes.emptyDescription': 'Las notas de cuidado se generan automáticamente al finalizar las conversaciones.',
    'patient.careNotes.generateNote': 'Generar Nota',
    'patient.careNotes.generating': 'Generando...',

    // Analytics
    'analytics.title': 'Tablero de Análisis',
    'analytics.subtitle': 'Monitoreo integral e información para la gestión de la atención al paciente',
    'analytics.timeRange': 'Rango de Tiempo:',
    'analytics.range.7d': 'Últimos 7 Días',
    'analytics.range.30d': 'Últimos 30 Días',
    'analytics.range.all': 'Todo el Tiempo',
    'analytics.totalPatients': 'Total de Pacientes',
    'analytics.activeInSystem': 'Activos en el sistema',
    'analytics.totalMessages': 'Total de Mensajes',
    'analytics.allConversations': 'Todas las conversaciones',
    'analytics.totalEscalations': 'Total de Escalaciones',
    'analytics.allAlerts': 'Todas las alertas',
    'analytics.unreviewed': 'Sin Revisar',
    'analytics.needsAttention': 'Necesita atención',
    'analytics.atRisk': 'Monitor de Pacientes en Riesgo',
    'analytics.noAtRisk': '✅ No hay pacientes que requieran atención inmediata',
    'analytics.unreviewedEscalations': 'escalación(es) sin revisar',
    'analytics.byLevel': 'Escalaciones por Nivel',
    'analytics.level.emergency': 'Emergencia',
    'analytics.level.urgent': 'Urgente',
    'analytics.level.moderate': 'Moderado',
    'analytics.byStatus': 'Escalaciones por Estado',
    'analytics.status.unreviewed': 'Sin Revisar',
    'analytics.status.reviewed': 'Revisado',
    'analytics.status.resolved': 'Resuelto',
    'analytics.trend': 'Tendencia de Escalación',
    'analytics.showing': 'Mostrando',
    'analytics.messageActivity': 'Actividad de Mensajes',
    'analytics.inbound': 'Mensajes Entrantes',
    'analytics.fromPatients': 'De pacientes',
    'analytics.outbound': 'Mensajes Salientes',
    'analytics.toPatients': 'A pacientes',
    'analytics.recentEscalations': 'Escalaciones Recientes (24h)',
    'analytics.noRecentEscalations': 'No hubo escalaciones en las últimas 24 horas',
    'analytics.escalationTriggered': 'Escalación activada',
    'analytics.loading': 'Cargando análisis...',

    // Message Action
    'message.startOutreach': 'Iniciar Alcance Autónomo',
    'message.confirm': 'El agente de IA enviará un mensaje inicial aprobado a {name} y continuará la conversación automáticamente.',
    'message.cancel': 'Cancelar',
    'message.start': 'Iniciar Alcance',
    'message.agentActive': 'Agente Activo',
    'message.viewFullLog': 'Ver registro completo',

    // Patient App
    'patientApp.title': 'Compañero de Cuidado HF',
    'patientApp.subtitle': 'Tu Compañero de Salud Cardíaca',
    'patientApp.placeholder': 'Escribe tu mensaje...',
    'patientApp.send': 'Enviar',
    'patientApp.largeText': 'Texto Grande',
    'patientApp.welcome': '¡Bienvenido!',
    'patientApp.intro': 'Soy tu Compañero de Cuidado AI. ¿Cómo te sientes hoy?',
    'patientApp.disclaimer': 'Este asistente AI proporciona información general de salud. Contacte 911 para emergencias.',
    'patientApp.noPatientId': '⚠️ No se proporcionó ID de paciente',
    'patientApp.accessFromDashboard': 'Por favor, acceda a esta página desde el tablero',
  },
};

/**
 * Hook for internationalization
 */
export function useI18n() {
  const [language, setLanguageState] = useState<Language>('en');

  useEffect(() => {
    // Load language from localStorage
    const stored = localStorage.getItem('app_language');
    if (stored === 'en' || stored === 'es') {
      setLanguageState(stored);
    }
  }, []);

  const setLanguage = (lang: Language) => {
    setLanguageState(lang);
    localStorage.setItem('app_language', lang);
  };

  const t = (key: string, params?: Record<string, string>): string => {
    let translation = translations[language][key] || key;

    // Replace {param} placeholders
    if (params) {
      Object.keys(params).forEach(paramKey => {
        translation = translation.replace(`{${paramKey}}`, params[paramKey]);
      });
    }

    return translation;
  };

  return { language, setLanguage, t };
}
