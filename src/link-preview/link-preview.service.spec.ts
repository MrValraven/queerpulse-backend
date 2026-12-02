import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
} from '../common/image-url';
import { verifyLinkPreviewImageToken } from './link-preview-image-token';
import { LinkPreviewService } from './link-preview.service';
import { emptyPreview } from './link-preview.response';
import { safeFetchHtml } from './ssrf';

jest.mock('./ssrf', () => ({ safeFetchHtml: jest.fn() }));

const mockedSafeFetchHtml = jest.mocked(safeFetchHtml);
const OWN_ORIGIN = 'https://queerpulse.test';
const STUDIO_ID = '0f8a3c2e-5b1d-4e6f-9a7b-1c2d3e4f5a6b';
const originalFrontendUrl = process.env.FRONTEND_URL;

beforeEach(() => {
  process.env.FRONTEND_URL = OWN_ORIGIN;
  mockedSafeFetchHtml.mockReset();
  mockedSafeFetchHtml.mockResolvedValue({
    html: '<html><head><meta property="og:title" content="Elsewhere"></head></html>',
    finalUrl: 'https://elsewhere.example/page',
  });
});

afterAll(() => {
  if (originalFrontendUrl === undefined) {
    delete process.env.FRONTEND_URL;
  } else {
    process.env.FRONTEND_URL = originalFrontendUrl;
  }
});

describe('LinkPreviewService Studio refusal (Studio rich cards)', () => {
  it.each([
    `${OWN_ORIGIN}/studio/track?id=${STUDIO_ID}`,
    `${OWN_ORIGIN}/studio/album/dyke-bar-standards-1f9e04ab`,
    `${OWN_ORIGIN}/studio/preview/${'b'.repeat(43)}`,
    `${OWN_ORIGIN}/studio/artist?id=${STUDIO_ID}`,
    `${OWN_ORIGIN}/studio`,
    `${OWN_ORIGIN}/Studio/album?id=${STUDIO_ID}`,
    `${OWN_ORIGIN}/%73tudio/collection?id=${STUDIO_ID}`,
    `${OWN_ORIGIN}//studio/track?id=${STUDIO_ID}`,
    `${OWN_ORIGIN}\\studio\\track?id=${STUDIO_ID}`,
  ])('answers an empty card for %s without fetching it', async (url) => {
    const service = new LinkPreviewService();

    await expect(service.preview(url)).resolves.toEqual(emptyPreview(url));
    expect(mockedSafeFetchHtml).not.toHaveBeenCalled();
  });

  it('still unfurls a Studio path on another host', async () => {
    const service = new LinkPreviewService();

    await service.preview(
      `https://elsewhere.example/studio/track?id=${STUDIO_ID}`,
    );

    expect(mockedSafeFetchHtml).toHaveBeenCalledTimes(1);
  });

  it('still unfurls a page on this deployment outside Studio', async () => {
    const service = new LinkPreviewService();

    await service.preview(`${OWN_ORIGIN}/events`);

    expect(mockedSafeFetchHtml).toHaveBeenCalledWith(`${OWN_ORIGIN}/events`);
  });

  it('keeps request order in a batch and fetches only the links outside Studio', async () => {
    const service = new LinkPreviewService();
    const studioUrl = `${OWN_ORIGIN}/studio/track?id=${STUDIO_ID}`;
    const otherUrl = 'https://elsewhere.example/page';

    const previews = await service.previewMany([studioUrl, otherUrl]);

    expect(previews[0]).toEqual(emptyPreview(studioUrl));
    expect(previews[1]?.title).toBe('Elsewhere');
    expect(mockedSafeFetchHtml).toHaveBeenCalledTimes(1);
    expect(mockedSafeFetchHtml).toHaveBeenCalledWith(otherUrl);
  });
});

describe('LinkPreviewService Cinema refusal (Cinema links)', () => {
  it.each([
    'https://queerpulse.com/cinema/films/night-swim',
    'https://queerpulse.com/cinema',
    'https://www.queerpulse.com/cinema/filmmakers/ana',
  ])('refuses to unfurl any own-origin /cinema URL: %s', async (url) => {
    const service = new LinkPreviewService();

    await expect(service.preview(url)).resolves.toEqual(emptyPreview(url));
    expect(mockedSafeFetchHtml).not.toHaveBeenCalled();
  });

  it('still unfurls a /cinema path on another host', async () => {
    const service = new LinkPreviewService();

    await service.preview('https://elsewhere.example/cinema/films/night-swim');

    expect(mockedSafeFetchHtml).toHaveBeenCalledTimes(1);
  });
});

describe('LinkPreviewService image address (SEC-23)', () => {
  const API_ORIGIN = 'https://api.queerpulse.test';
  const OG_IMAGE = 'https://tracker.example/pixel.png?reader=1';

  beforeEach(() => {
    setImageUrlBase(API_ORIGIN);
  });

  afterEach(() => {
    resetImageUrlBaseForTesting();
  });

  it('hands the client a signed address on this API for the og:image', async () => {
    mockedSafeFetchHtml.mockResolvedValue({
      html: `<html><head><meta property="og:title" content="Elsewhere"><meta property="og:image" content="${OG_IMAGE}"></head></html>`,
      finalUrl: 'https://elsewhere.example/page',
    });
    const service = new LinkPreviewService();

    const preview = await service.preview('https://elsewhere.example/page');

    const prefix = `${API_ORIGIN}/link-preview-images/`;
    expect(preview.imageUrl?.startsWith(prefix)).toBe(true);
    expect(preview.imageUrl).not.toContain('tracker.example');
    const token = preview.imageUrl?.slice(prefix.length) ?? '';
    expect(verifyLinkPreviewImageToken(token)).toBe(OG_IMAGE);
    expect(JSON.stringify(preview)).not.toContain('imageSourceUrl');
  });

  it('resolves a relative og:image against the page before signing it', async () => {
    mockedSafeFetchHtml.mockResolvedValue({
      html: '<html><head><meta property="og:image" content="/img/card.jpg"></head></html>',
      finalUrl: 'https://elsewhere.example/page',
    });
    const service = new LinkPreviewService();

    const preview = await service.preview('https://elsewhere.example/page');

    const token =
      preview.imageUrl?.slice(`${API_ORIGIN}/link-preview-images/`.length) ??
      '';
    expect(verifyLinkPreviewImageToken(token)).toBe(
      'https://elsewhere.example/img/card.jpg',
    );
  });

  it('drops an og:image it cannot sign', async () => {
    mockedSafeFetchHtml.mockResolvedValue({
      html: '<html><head><meta property="og:title" content="Elsewhere"><meta property="og:image" content="data:image/png;base64,AAAA"></head></html>',
      finalUrl: 'https://elsewhere.example/page',
    });
    const service = new LinkPreviewService();

    const preview = await service.preview('https://elsewhere.example/page');

    expect(preview.imageUrl).toBeNull();
    expect(preview.title).toBe('Elsewhere');
  });
});
