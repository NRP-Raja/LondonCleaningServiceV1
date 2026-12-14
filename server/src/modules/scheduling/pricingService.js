import * as serviceRepository from './serviceRepository.js';
import { AppError } from '../../middleware/validate.js';

function parseBoundedInteger(raw, defaultValue, field, min, max) {
  if (raw === undefined || raw === null || raw === '') {
    return defaultValue;
  }
  if (
    typeof raw === 'boolean' ||
    (typeof raw === 'string' && raw.trim() === '')
  ) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `Field "${field}" must be an integer between ${min} and ${max}.`
    );
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      `Field "${field}" must be an integer between ${min} and ${max}.`
    );
  }
  return num;
}

export function calculateQuote(input = {}) {
  const serviceId = input.serviceId ?? input.service_id;
  const serviceSlug = input.serviceSlug ?? input.service_slug;

  let service = null;
  if (serviceId !== undefined && serviceId !== null && serviceId !== '') {
    service = serviceRepository.findServiceById(Number(serviceId));
  } else if (serviceSlug) {
    service = serviceRepository.findServiceBySlug(String(serviceSlug).trim());
  }

  if (!service || !service.is_active) {
    throw new AppError(
      404,
      'SERVICE_NOT_FOUND',
      'Requested cleaning service was not found or is inactive.'
    );
  }

  const bedrooms = parseBoundedInteger(input.bedrooms, 1, 'bedrooms', 0, 30);
  const bathrooms = parseBoundedInteger(input.bathrooms, 1, 'bathrooms', 0, 30);
  const squareFootage = parseBoundedInteger(
    input.squareFootage ?? input.square_footage,
    0,
    'squareFootage',
    0,
    100000
  );

  // Resolve add-ons from ids, slugs, or mixed array
  const hasRawAddons =
    input.addonIds !== undefined ||
    input.addon_ids !== undefined ||
    input.addonSlugs !== undefined ||
    input.addon_slugs !== undefined ||
    input.addons !== undefined;

  const rawAddons =
    input.addonIds ??
    input.addon_ids ??
    input.addonSlugs ??
    input.addon_slugs ??
    input.addons ??
    [];

  if (hasRawAddons && rawAddons !== null && !Array.isArray(rawAddons)) {
    throw new AppError(
      400,
      'INVALID_ADDON',
      'Add-ons must be provided as an array of valid add-on IDs or slugs.'
    );
  }

  const idCandidates = [];
  const slugCandidates = [];
  for (const item of rawAddons || []) {
    if (typeof item === 'number') {
      if (!Number.isInteger(item) || item <= 0) {
        throw new AppError(
          400,
          'INVALID_ADDON',
          `Invalid add-on ID "${item}".`
        );
      }
      idCandidates.push(item);
    } else if (typeof item === 'string') {
      const trimmed = item.trim();
      if (!trimmed) {
        throw new AppError(
          400,
          'INVALID_ADDON',
          'Add-on identifier cannot be empty.'
        );
      }
      if (/^\d+$/.test(trimmed)) {
        const parsedId = Number(trimmed);
        if (!Number.isInteger(parsedId) || parsedId <= 0) {
          throw new AppError(
            400,
            'INVALID_ADDON',
            `Invalid add-on ID "${trimmed}".`
          );
        }
        idCandidates.push(parsedId);
      } else {
        slugCandidates.push(trimmed);
      }
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      if (item.id !== undefined && item.id !== null && item.id !== '') {
        const parsedId = Number(item.id);
        if (!Number.isInteger(parsedId) || parsedId <= 0) {
          throw new AppError(
            400,
            'INVALID_ADDON',
            `Invalid add-on ID "${item.id}".`
          );
        }
        idCandidates.push(parsedId);
      } else if (typeof item.slug === 'string' && item.slug.trim()) {
        slugCandidates.push(item.slug.trim());
      } else {
        throw new AppError(
          400,
          'INVALID_ADDON',
          'Each add-on object must include a valid id or slug.'
        );
      }
    } else {
      throw new AppError(
        400,
        'INVALID_ADDON',
        'Each add-on must be a valid add-on ID or slug.'
      );
    }
  }

  const uniqueIds = Array.from(new Set(idCandidates));
  const uniqueSlugs = Array.from(new Set(slugCandidates));

  const resolvedById = serviceRepository.findAddonsByIds(uniqueIds);
  const resolvedBySlug = serviceRepository.findAddonsBySlugs(uniqueSlugs);

  const foundIdSet = new Set(resolvedById.map((a) => Number(a.id)));
  const missingIds = uniqueIds.filter((id) => !foundIdSet.has(id));
  if (missingIds.length > 0) {
    throw new AppError(
      400,
      'INVALID_ADDON',
      `Unknown or inactive add-on ID(s): ${missingIds.join(', ')}.`
    );
  }

  const foundSlugSet = new Set(resolvedBySlug.map((a) => a.slug));
  const missingSlugs = uniqueSlugs.filter((slug) => !foundSlugSet.has(slug));
  if (missingSlugs.length > 0) {
    throw new AppError(
      400,
      'INVALID_ADDON',
      `Unknown or inactive add-on slug(s): ${missingSlugs.join(', ')}.`
    );
  }

  const addonMap = new Map();
  for (const addon of [...resolvedById, ...resolvedBySlug]) {
    addonMap.set(addon.id, addon);
  }
  const selectedAddons = Array.from(addonMap.values());

  const vatRatePercent = Number(
    serviceRepository.getSetting('vat_rate_percent', '20')
  );

  const basePricePence = service.base_price_pence;
  const bedroomsPence = bedrooms * service.per_bedroom_pence;
  const bathroomsPence = bathrooms * service.per_bathroom_pence;
  const sqftBlocks = squareFootage > 0 ? Math.ceil(squareFootage / 100) : 0;
  const sqftPence = sqftBlocks * service.per_100sqft_pence;
  const addonsPence = selectedAddons.reduce((sum, a) => sum + a.price_pence, 0);

  const subtotalPence =
    basePricePence + bedroomsPence + bathroomsPence + sqftPence + addonsPence;
  const vatPence = Math.round(subtotalPence * (vatRatePercent / 100));
  const totalPricePence = subtotalPence + vatPence;

  const addonsDurationMins = selectedAddons.reduce(
    (sum, a) => sum + a.extra_duration_mins,
    0
  );
  const estimatedDurationMins =
    service.base_duration_mins +
    bedrooms * service.mins_per_bedroom +
    bathrooms * service.mins_per_bathroom +
    addonsDurationMins;

  return {
    currency: 'GBP',
    service: {
      id: service.id,
      slug: service.slug,
      name: service.name
    },
    bedrooms,
    bathrooms,
    squareFootage,
    addons: selectedAddons.map((a) => ({
      id: a.id,
      slug: a.slug,
      name: a.name,
      price_pence: a.price_pence,
      extra_duration_mins: a.extra_duration_mins
    })),
    basePricePence,
    bedroomsPence,
    bathroomsPence,
    sqftPence,
    addonsPence,
    subtotalPence,
    vatRatePercent,
    vatPence,
    totalPricePence,
    estimatedDurationMins
  };
}
