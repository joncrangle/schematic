import type { WorkerMessages } from "../localeWorkerMessage";

export const esWorkerMessages = {
  offlineDocumentTitle: "Sin conexión",
  offlineHeading: "No se puede obtener el estado del transporte en vivo",
  offlineMessage:
    "Usted no tiene conexión. Revise su conexión a Internet para recibir información del transporte en tiempo real.",
  offlineApiError: "Sin conexión",
  offlineApiMessage: "No se puede obtener el estado del transporte en vivo sin conexión.",
  genericPushTitle: "🚨 Interrupción del servicio de transporte",
  genericPushBody: "Se detectó una interrupción grave en su trayecto.",
} satisfies WorkerMessages;
