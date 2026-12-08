import { ConfigService } from '@nestjs/config';
import { DocEngineService } from './doc-engine.service';

describe('DocEngineService', () => {
  let service: DocEngineService;
  let configService: jest.Mocked<Pick<ConfigService, 'get'>>;
  const originalFetch = global.fetch;

  beforeEach(() => {
    configService = {
      get: jest.fn().mockReturnValue('http://doc-engine.local:8000/'),
    };
    service = new DocEngineService(configService as unknown as ConfigService);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('calls POST /v1/decide with payload and returns decision response', async () => {
    const mockResponse = {
      task: 'page_triage',
      provider: 'gemini-decision-1',
      model: 'gemini-decision-1',
      output_tokens: 0,
      latency_ms: 35,
      answers: {
        document_type: {
          type: 'choice',
          choice: 'invoice',
          confidence: 0.92,
        },
      },
      escalated: true,
      fallback_trail: ['gemini-decision-1:ok'],
    };

    const fetchMock = jest.fn().mockResolvedValueOnce({
      ok: true,
      json: jest.fn().mockResolvedValueOnce(mockResponse),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const payload = {
      task: 'page_triage',
      input_text: 'Invoice #1234 Total $9,999.00',
      questions: {},
      context: { document_id: 'doc-1' },
    };

    const result = await service.decide(payload);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://doc-engine.local:8000/v1/decide',
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
    );
    expect(result).toEqual(mockResponse);
  });

  it('throws descriptive error when /v1/decide returns non-OK HTTP status', async () => {
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: false,
      status: 503,
      text: jest.fn().mockResolvedValueOnce('Service unavailable'),
    }) as unknown as typeof fetch;

    await expect(
      service.decide({ task: 'page_triage', input_text: 'Sample text' }),
    ).rejects.toThrow('doc-engine /v1/decide returned HTTP 503');
  });
});
