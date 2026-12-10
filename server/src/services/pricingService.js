import * as serviceModel from '../models/serviceModel.js';
import { AppError } from '../middleware/validate.js';

export function calculateQuote(input = {}) {
  const serviceId = input.serviceId ?? input.service_id;
  const serviceSlug = input.serviceSlug ?? input.service_slug;

  let service = null;
  if (serviceId !== undefined && serviceId !== null && serviceId !== '') {
    service = serviceModel.findServiceById(Number(serviceId));
  } else if (serviceSlug) {
    service = serviceModel.findServiceBySlug(String(serviceSlug).trim());
  }

  if (!service || !service.is_active) {
    throw new AppError(
      404,
      'SERVICE_NOT_FOUND',
      'Requested cleaning service was not found or is inactive.'
    );
  }

  const bedrooms = Number(input.bedrooms ?? 1);
  const bathrooms = Number(input.bathrooms ?? 1);
  const squareFootage = Number(
    input.squareFootage ?? input.square_footage ?? 0
  );

  if (!Number.isFinite(bedrooms) || bedrooms < 0) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Field "bedrooms" must be a non-negative number.'
    );
  }
  if (!Number.isFinite(bathrooms) || bathrooms < 0) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Field "bathrooms" must be a non-negative number.'
    );
  }
  if (!Number.isFinite(squareFootage) || squareFootage < 0) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Field "squareFootage" must be a non-negative number.'
    );
  }

  // Resolve add-ons from ids, slugs, or mixed array
  const rawAddons =
    input.addonIds ??
    input.addon_ids ??
    input.addonSlugs ??
    input.addon_slugs ??
    input.addons ??
    [];

  const idCandidates = [];
  const slugCandidates = [];
  if (Array.isArray(rawAddons)) {
    for (const item of rawAddons) {
      if (typeof item === 'number' || /^\d+$/.test(String(item))) {
        idCandidates.push(Number(item));
      } else if (typeof item === 'string' && item.trim()) {
        slugCandidates.push(item.trim());
      } else if (item && typeof item === 'object') {
        if (item.id) idCandidates.push(Number(item.id));
        else if (item.slug) slugCandidates.push(String(item.slug).trim());
      }
    }
  }

  const resolvedById = serviceModel.findAddonsByIds(idCandidates);
  const resolvedBySlug = serviceModel.findAddonsBySlugs(slugCandidates);

  const addonMap = new Map();
  for (const addon of [...resolvedById, ...resolvedBySlug]) {
    addonMap.set(addon.id, addon);
  }
  const selectedAddons = Array.from(addonMap.values());

  const vatRatePercent = Number(
    serviceModel.getSetting('vat_rate_percent', '20')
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
