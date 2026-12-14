import { asyncHandler } from '../../middleware/validate.js';
import * as reportingService from './reportingService.js';

export const serveAuthorizedUpload = asyncHandler(async (req, res) => {
  const { filename, uploadsRoot, cacheMaxAgeSec, contentType } =
    reportingService.resolveAuthorizedUpload({
      filename: req.params?.filename ?? '',
      rawExp: req.query?.exp,
      rawSig: req.query?.sig,
      user: req.user
    });

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', 'inline');
  res.setHeader('Cache-Control', `private, max-age=${cacheMaxAgeSec}`);
  res.setHeader('Content-Type', contentType);

  return res.sendFile(filename, {
    root: uploadsRoot,
    cacheControl: false,
    dotfiles: 'deny'
  });
});
