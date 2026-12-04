// Reads configuration from the environment once, with defaults.

export const MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];
export const DEFAULT_MODEL = 'claude-opus-5-5';
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024; // Document AI online processing limit
export const ALLOWED_MIME_TYPES = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/tiff',
  'image/gif',
  'image/webp',
  'image/bmp',
];

export function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT || 3100),
    production: env.NODE_ENV === 'production',
    trustProxy: env.TRUST_PROXY,
    // Public URL of the app, used as the redirect in invite emails.
    publicUrl: env.APP_URL || '',
    serverless: Boolean(env.VERCEL || env.AWS_LAMBDA_FUNCTION_NAME || env.K_SERVICE),
    supabase: {
      url: env.SUPABASE_URL || '',
      anonKey: env.SUPABASE_ANON_KEY || '',
      serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY || '',
      bucket: env.SUPABASE_BUCKET || 'documents',
    },
    docai: {
      projectId: env.DOCAI_PROJECT_ID || env.GOOGLE_CLOUD_PROJECT || '',
      location: env.DOCAI_LOCATION || 'us',
      processorId: env.DOCAI_PROCESSOR_ID || '',
      // Service account JSON for hosts without a credentials file (Vercel etc.).
      credentialsJson: env.GOOGLE_CREDENTIALS_JSON || '',
    },
    llm: {
      // Defaults to the Anthropic SDK's own credential lookup (ANTHROPIC_API_KEY, ...).
      effort: EFFORTS.includes(env.LLM_EFFORT) ? env.LLM_EFFORT : 'medium',
    },
  };
}
