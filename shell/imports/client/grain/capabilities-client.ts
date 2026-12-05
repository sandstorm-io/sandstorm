import { TAPi18n } from "/imports/tapi18n";
import { Meteor } from "meteor/meteor";
import { Mongo } from "meteor/mongo";
import { Template } from "meteor/templating";
import { check } from "meteor/check";
import { globalDb } from "/imports/db-deprecated";
import { computeTitleFromTokenOwnerUser } from "/imports/client/model-helpers";
import { externalHttpMethods } from "/imports/shared/external-http-methods";
import { GrainView } from "/imports/client/grain/grainview";

interface LocalizedText {
  defaultText?: string;
  localizations?: Array<{ locale: string; text: string }>;
}

function appText(value?: LocalizedText) {
  if (!value?.localizations?.length) return value?.defaultText;
  for (const language of navigator.languages || [navigator.language]) {
    for (const candidate of [language, language.split("-")[0]]) {
      const match = value.localizations.find(item => item.locale?.toLowerCase() === candidate.toLowerCase());
      if (match?.text) return match.text;
    }
  }
  return value?.defaultText;
}

interface SavedDetails {
  kind: string;
  providerId?: string;
  httpOrigin?: string;
  auth?: string;
  transport?: string;
  services?: string[] | null;
  role?: { title?: LocalizedText; roleId?: number; allAccess: boolean; added: string[]; removed: string[] };
}

interface ReceivedCapability {
  _id: string;
  grainId: string;
  label?: LocalizedText;
  kind?: string;
  details?: SavedDetails;
  revoked?: boolean;
  expires?: Date;
  expiresIfUnused?: Date;
  created?: Date;
}

const receivedCapabilities = new Mongo.Collection<ReceivedCapability>("grainReceivedCapabilities");
const capabilityKey = "grains.capabilities.";
interface Descriptor {
  quality?: string;
  tags: Array<{
    id: string;
    interfaceName?: string;
    api?: { canonicalUrl?: string; authentication?: string; oauthScopes?: string[] };
    unreadable?: boolean;
  }>;
}

const offeredCapabilities = new Mongo.Collection<{ _id: string; offers: Descriptor[] }>(
    "grainOfferedCapabilities");

function providerLink(id?: string) {
  if (!id) return;
  const accountId = Meteor.userId();
  const available = { trashed: { $exists: false }, suspended: { $ne: true } };
  const grain = globalDb.collections.grains.findOne(id);
  if (grain && grain.userId === accountId && !grain.trashed && !grain.suspended) {
    return { id, title: grain.title || TAPi18n.__(capabilityKey + "openProvider") };
  }

  const share = globalDb.collections.apiTokens.findOne({
    grainId: id, "owner.user.accountId": accountId, revoked: { $ne: true }, ...available,
  }, { sort: { created: 1 } });
  if (share) {
    const { title } = computeTitleFromTokenOwnerUser(share.owner.user);
    return { id, title: title || TAPi18n.__(capabilityKey + "openProvider") };
  }
}

function capabilityLabel(capability: ReceivedCapability) {
  const text = appText(capability.label);
  const kind = capability.details?.kind || capability.kind;
  const label = kind === "grainView" ? text?.replace(/^Grain with title: /, "") : text;
  return label || TAPi18n.__(capabilityKey + "unnamed", { id: capability._id.slice(0, 8) });
}

function savedCapabilityRow(cap: ReceivedCapability) {
  const details = cap.details;
  const label = capabilityLabel(cap);
  const typeDetails: string[] = [];
  if (details?.auth) typeDetails.push(TAPi18n.__(capabilityKey + "auth." + details.auth));
  if (details?.transport) typeDetails.push(TAPi18n.__(capabilityKey + "transport." + details.transport));
  const role = details?.role;
  if (role) {
    const roleTitle = appText(role.title) || (role.allAccess && TAPi18n.__(capabilityKey + "allAccess"));
    if (roleTitle) typeDetails.push(TAPi18n.__(capabilityKey + "assignedRole", { role: roleTitle }));
    else if (role.roleId !== undefined) typeDetails.push(TAPi18n.__(capabilityKey + "roleId", { id: role.roleId }));
    if (role.added.length) typeDetails.push(TAPi18n.__(capabilityKey + "adds", { names: role.added.join(", ") }));
    if (role.removed.length) typeDetails.push(TAPi18n.__(capabilityKey + "removes", { names: role.removed.join(", ") }));
  }

  let verifierServices;
  if (details?.kind === "emailVerifier") {
    verifierServices = details.services == null ? TAPi18n.__(capabilityKey + "allServices") :
        details.services.join(", ") || TAPi18n.__(capabilityKey + "noServices");
  }

  const status: string[] = [];
  if (cap.revoked) status.push(TAPi18n.__(capabilityKey + "revoked"));
  if (cap.expires) status.push(TAPi18n.__(capabilityKey + "expires", { date: cap.expires.toLocaleString() }));
  if (cap.expiresIfUnused) status.push(TAPi18n.__(capabilityKey + "expiresIfUnused", {
    date: cap.expiresIfUnused.toLocaleString(),
  }));

  return {
    _id: cap._id, label,
    provider: providerLink(details?.providerId), httpOrigin: details?.httpOrigin, verifierServices,
    type: TAPi18n.__(capabilityKey + "kinds." + (details?.kind || cap.kind || "unknown")),
    typeDetails, status, created: cap.created,
  };
}

Template.sandstormGrainCapabilities.onCreated(function() {
  const instance = Template.instance();
  instance.autorun(() => {
    const data = Template.currentData();
    check(data, { grain: GrainView });
    instance.subscribe("grainCapabilities", data.grain.grainId());
  });
});

Template.sandstormGrainCapabilities.helpers({
  httpMethods() {
    return Object.values(externalHttpMethods).join("/");
  },

  savedCapabilitiesTable() {
    const grainId = Template.currentData().grain.grainId();
    const rows = receivedCapabilities.find({ grainId },
        { sort: { created: -1, _id: 1 } }).map(savedCapabilityRow);
    return { rows, showStatus: rows.some(row => row.status.length > 0) };
  },

  offeredCapabilitiesTable() {
    const grainId = Template.currentData().grain.grainId();
    const descriptors: Descriptor[] = offeredCapabilities.findOne(grainId)?.offers || [];
    const offers = descriptors.map(descriptor => {
      const tags = descriptor.tags.map((tag, index) => ({
        first: index === 0,
        id: "0x" + BigInt(tag.id).toString(16),
        name: tag.interfaceName,
        hasDetails: !!(tag.api?.canonicalUrl || tag.api?.authentication ||
            tag.api?.oauthScopes || tag.unreadable),
        canonicalUrl: tag.api?.canonicalUrl,
        authentication: tag.api?.authentication,
        oauthScopes: tag.api?.oauthScopes?.join(", "),
        hasOAuth: tag.api?.oauthScopes !== undefined,
        unreadable: tag.unreadable,
      }));
      return {
        tags,
        preferred: descriptor.quality === "preferred",
        quality: TAPi18n.__(capabilityKey + (descriptor.quality === "preferred" ? "preferred" : "acceptable")),
      };
    });
    const tags = offers.flatMap(offer => offer.tags);
    const columns = {
      details: tags.some(tag => tag.hasDetails),
      quality: offers.some(offer => offer.preferred),
    };
    const columnCount = 1 + Object.values(columns).filter(Boolean).length;
    return { offers, columns, columnCount, untaggedColspan: columnCount - Number(columns.quality) };
  },
});

Template.sandstormGrainCapabilities.events({
  "click .drop-grain-capability"(event: MouseEvent) {
    const button = event.currentTarget as HTMLButtonElement;
    const tokenId = button.dataset.tokenId;
    const grainId = Template.currentData().grain.grainId();
    const cap = receivedCapabilities.findOne({ _id: tokenId, grainId });
    if (!cap) return;
    const message = TAPi18n.__(capabilityKey + "confirmDrop", { label: capabilityLabel(cap) });
    if (!window.confirm(message)) return;

    button.disabled = true;
    Meteor.call("dropGrainCapabilityAndRestart", grainId, tokenId, (err: Meteor.Error | undefined) => {
      button.disabled = false;
      if (err?.error === "grain-restart-failed") {
        window.alert(TAPi18n.__(capabilityKey + "restartFailedAfterDrop"));
      } else if (err) {
        window.alert(TAPi18n.__(capabilityKey + "dropFailed", { message: err.message }));
      }
    });
  },
});
