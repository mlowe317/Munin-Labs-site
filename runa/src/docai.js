// Google Document AI: OCR (and entities, when the processor is a custom extractor).

import { DocumentProcessorServiceClient } from '@google-cloud/documentai';

export function createDocAI(config, { ClientClass = DocumentProcessorServiceClient } = {}) {
  const { projectId, location, processorId, credentialsJson } = config.docai;
  const configured = Boolean(projectId && processorId);
  let client;

  function getClient() {
    if (!client) {
      const options = { apiEndpoint: `${location}-documentai.googleapis.com` };
      if (credentialsJson) {
        const credentials = JSON.parse(credentialsJson);
        options.credentials = credentials;
        options.projectId = credentials.project_id || projectId;
      }
      client = new ClientClass(options);
    }
    return client;
  }

  return {
    configured,
    // processorOverride lets a use case point at its own (e.g. custom-trained) processor.
    async process({ content, mimeType, processorOverride }) {
      if (!configured && !processorOverride) throw new Error('Document AI is not configured');
      const name = `projects/${projectId}/locations/${location}/processors/${processorOverride || processorId}`;
      const [result] = await getClient().processDocument({
        name,
        rawDocument: { content: Buffer.from(content).toString('base64'), mimeType },
      });
      const doc = result.document || {};
      return {
        text: doc.text || '',
        pageCount: doc.pages?.length || 0,
        entities: (doc.entities || []).map((e) => ({
          type: e.type,
          value: e.normalizedValue?.text || e.mentionText || '',
          confidence: e.confidence ?? null,
        })),
      };
    },
  };
}
