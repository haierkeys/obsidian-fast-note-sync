export const DEFAULT_API_TOKEN_SECRET = "fast-note-sync-api-token"

interface ApiTokenOwner {
  app: {
    secretStorage: {
      getSecret(id: string): string | null
      setSecret(id: string, secret: string): void
    }
  }
  settings: { apiTokenSecret: string }
}

export function getApiToken({ app, settings }: ApiTokenOwner): string {
  if (!settings.apiTokenSecret) return ""
  return app.secretStorage.getSecret(settings.apiTokenSecret) ?? ""
}

// Always writes to the plugin's own secret: the selected one may be shared with other plugins.
export function setApiToken({ app, settings }: ApiTokenOwner, token: string): void {
  app.secretStorage.setSecret(DEFAULT_API_TOKEN_SECRET, token)
  settings.apiTokenSecret = DEFAULT_API_TOKEN_SECRET
}

export function migrateApiToken({ app, settings }: ApiTokenOwner, legacyToken: string): void {
  if (!legacyToken) return

  const id = settings.apiTokenSecret || DEFAULT_API_TOKEN_SECRET
  if (!app.secretStorage.getSecret(id)) {
    app.secretStorage.setSecret(id, legacyToken)
  }
  settings.apiTokenSecret = id
}
