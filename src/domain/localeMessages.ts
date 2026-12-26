import type { UiLocale } from "~/domain/locale";

export interface LocaleMessages {
  readonly recordedClosure: {
    readonly network: string;
    /** The operator's own words name the routes. */
    readonly routes: string;
  };
  readonly notifications: {
    readonly active: {
      readonly lineTarget: string;
      readonly genericTarget: string;
      readonly title: string;
      readonly fallbackTitle: string;
      readonly fallbackBody: string;
    };
    readonly recovery: {
      readonly lineTarget: string;
      readonly routeTarget: string;
      readonly genericTarget: string;
      readonly title: string;
      readonly body: string;
      readonly qualifiedTitle: string;
      readonly delaysRemainBody: string;
      readonly closureOverTitle: string;
      readonly closureOverBody: string;
      readonly closureOverGenericBody: string;
    };
  };
}

/** Server notification and closure copy. Worker catalogs load separately through the page. */
export const LOCALE_MESSAGES = {
  "en-CA": {
    recordedClosure: { network: "No service on {date}.", routes: "{date}: {text}" },
    notifications: {
      active: {
        lineTarget: "Line {id}",
        genericTarget: "Transit",
        title: "🚨 {target}: {alert}",
        fallbackTitle: "Transit Alert",
        fallbackBody: "Transit service alert",
      },
      recovery: {
        lineTarget: "Line {id}",
        routeTarget: "Route {id}",
        genericTarget: "Transit service",
        title: "✅ Service Resumed: {target}",
        body: "Normal service has resumed on {target}.",
        qualifiedTitle: "⚠️ Service Update: {target}",
        delaysRemainBody: "The severe disruption on {target} has ended; delays may remain.",
        closureOverTitle: "ℹ️ Closure Over: {target}",
        closureOverBody:
          "The closure for {date} is over. Check the schedule for the next service on {target}.",
        closureOverGenericBody:
          "The closure for {date} is over. Check the schedule for the next service.",
      },
    },
  },
  "fr-CA": {
    recordedClosure: { network: "Aucun service le {date}.", routes: "{date} : {text}" },
    notifications: {
      active: {
        lineTarget: "Ligne {id}",
        genericTarget: "Transport",
        title: "🚨 {target} : {alert}",
        fallbackTitle: "Alerte de transport",
        fallbackBody: "Alerte sur le service de transport.",
      },
      recovery: {
        lineTarget: "Ligne {id}",
        routeTarget: "Itinéraire {id}",
        genericTarget: "Service de transport",
        title: "✅ Service rétabli : {target}",
        body: "Le service normal a repris sur {target}.",
        qualifiedTitle: "⚠️ Mise à jour du service : {target}",
        delaysRemainBody:
          "{target} : la perturbation majeure est terminée, mais des retards sont encore possibles.",
        closureOverTitle: "ℹ️ Fermeture terminée : {target}",
        closureOverBody:
          "La fermeture du {date} est terminée. Consultez l’horaire pour connaître le prochain service : {target}.",
        closureOverGenericBody:
          "La fermeture du {date} est terminée. Consultez l’horaire pour connaître le prochain service.",
      },
    },
  },
  "es-US": {
    recordedClosure: { network: "Sin servicio el {date}.", routes: "{date}: {text}" },
    notifications: {
      active: {
        lineTarget: "Línea {id}",
        genericTarget: "Transporte",
        title: "🚨 {target}: {alert}",
        fallbackTitle: "Alerta de transporte",
        fallbackBody: "Alerta del servicio de transporte",
      },
      recovery: {
        lineTarget: "Línea {id}",
        routeTarget: "Ruta {id}",
        genericTarget: "Servicio de transporte",
        title: "✅ Servicio restablecido: {target}",
        body: "{target}: se restableció el servicio normal.",
        qualifiedTitle: "⚠️ Actualización del servicio: {target}",
        delaysRemainBody:
          "{target}: la interrupción grave terminó, pero es posible que continúen los retrasos.",
        closureOverTitle: "ℹ️ Cierre terminado: {target}",
        closureOverBody:
          "El cierre del {date} terminó. Consulte el horario para conocer el próximo servicio: {target}.",
        closureOverGenericBody:
          "El cierre del {date} terminó. Consulte el horario para conocer el próximo servicio.",
      },
    },
  },
} satisfies Record<UiLocale, LocaleMessages>;

export function getLocaleMessages(locale: UiLocale): LocaleMessages {
  return LOCALE_MESSAGES[locale];
}

export function formatLocaleMessage(
  template: string,
  values: Readonly<Record<string, string>>,
): string {
  return template.replace(/\{([^}]+)\}/g, (placeholder, key: string) => values[key] ?? placeholder);
}
