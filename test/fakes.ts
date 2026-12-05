import assert from 'node:assert/strict';
import { enums, services } from 'google-ads-api';
import { AdsError, type AdsPort, type Operation } from '../src/ads.ts';
import type { BatchClient, BatchRequest, BatchResult } from '../src/copy.ts';
import { AppDb } from '../src/db.ts';

export const H = Array.from({ length: 15 }, (_, i) => `Headline Number ${i + 1}`);
export const D = Array.from({ length: 4 }, (_, i) => `Description number ${i + 1} for this article.`);
export const P = ['Easy-Recipes', 'Step-By-Step'];

// A fresh database for each test, on the local Postgres (TEST_DATABASE_URL, default port 5433).
const ADMIN = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5433/postgres';
let counter = 0;
export async function freshDb(): Promise<AppDb> {
  const name = `cb_test_${process.pid}_${Date.now()}_${counter++}`;
  const admin = new AppDb(ADMIN);
  await admin.pool.query(`CREATE DATABASE ${name}`);
  await admin.close();
  const url = new URL(ADMIN);
  url.pathname = `/${name}`;
  const db = new AppDb(url.toString());
  await db.migrate();
  return db;
}

export class FakeBatches implements BatchClient {
  sent: BatchRequest[][] = [];
  themes = ['Chicken', 'Cakes', 'Other'];
  // Default answers: a theme list, a tag by keyword, complete ad copy.
  answer: (req: BatchRequest) => BatchResult = (req) => this.defaultAnswer(req);
  defaultAnswer(req: BatchRequest): BatchResult {
    if (req.custom_id === 'themes') return { custom_id: req.custom_id, type: 'succeeded', text: JSON.stringify({ themes: this.themes }) };
    if (req.custom_id.startsWith('t')) {
      const content = (req.params.messages as { content: string }[])[0].content;
      const keyword = content.match(/Search keywords: ([^,\n]*)/)![1].toLowerCase();
      const allowed = (req.params.output_config as any).format.schema.properties.theme.enum as string[];
      const theme = allowed.find((t) => keyword.includes(t.toLowerCase().replace(/s$/, ''))) ?? 'Other';
      return { custom_id: req.custom_id, type: 'succeeded', text: JSON.stringify({ theme, topic: keyword.split(' ').slice(0, 2).join(' ') }) };
    }
    return { custom_id: req.custom_id, type: 'succeeded', text: JSON.stringify({ paths: P, descriptions: D, headlines: H }) };
  }
  async create(requests: BatchRequest[]) {
    this.sent.push(requests);
    return { id: `batch_${process.pid}_${this.sent.length}_${Math.random().toString(36).slice(2, 8)}` };
  }
  // Number of status checks a batch stays "running" before it ends (0 = ends at the first check).
  runningChecks = 0;
  private checks = new Map<string, number>();
  async status(id: string) {
    const seen = this.checks.get(id) ?? 0;
    this.checks.set(id, seen + 1);
    return { ended: seen >= this.runningChecks, counts: {} };
  }
  async *results(id: string) {
    const requests = this.sent[Number(id.split('_')[2]) - 1];
    for (const r of requests) yield this.answer(r);
  }
  ofKind(prefix: 'themes' | 't' | 'a'): BatchRequest[][] {
    return this.sent.filter((b) => (prefix === 'themes' ? b[0].custom_id === 'themes' : b[0].custom_id !== 'themes' && b[0].custom_id.startsWith(prefix)));
  }
}

interface FakeCampaign {
  id: string;
  resource: string;
  fields: Record<string, any>;
  budgetMicros: number;
  locations: string[];
  languages: string[];
  labels: string[];
  removed: boolean;
  budget?: string; // resource name of the campaign's budget
}

// An in-memory Google Ads account: stores what is created, answers the queries the app makes,
// and checks every operation is a valid Google Ads API message.
export class FakeAds implements AdsPort {
  calls: { operations: Operation[]; validateOnly: boolean }[] = [];
  queries: string[] = [];
  currency = 'INR';
  countries: Record<string, { id: string; name: string }> = { US: { id: '2840', name: 'United States' }, GB: { id: '2826', name: 'United Kingdom' }, CA: { id: '2124', name: 'Canada' } };
  languageList: Record<string, { id: string; name: string }> = { en: { id: '1000', name: 'English' }, es: { id: '1003', name: 'Spanish' }, zh_CN: { id: '1017', name: 'Chinese (simplified)' } };
  labels = new Map<string, string>(); // name -> resource
  campaigns: FakeCampaign[] = [];
  budgets = new Map<string, number>();
  adGroups: { id: string; name: string; campaignId: string; status?: number; cpc?: number; keywordBid?: boolean }[] = [];
  keywords: { adGroupId: string; text: string; matchType: number }[] = [];
  ads: { id: string; adGroupId: string; url: string; headlines: string[]; path1?: string; path2?: string; status?: number }[] = [];
  failResource: string | undefined; // Google rejects any update of this resource name
  failPath: string | undefined; // Google rejects any ad whose first display path part is this
  failLists = false; // the country list query fails (as for an account that may not be asked)
  failAdUrl: string | undefined; // Google rejects the ad with this final URL
  failKeyword: string | undefined; // Google rejects this keyword
  failNext: { kind: 'quota' | 'concurrent' | 'campaign'; times: number } | undefined; // the next N real mutates fail like this
  // Google's own daily limit: operations still allowed. A request needing more is refused whole (nothing is created).
  quotaLeft: number | undefined;
  failUpdateOf: string | undefined; // Google refuses to change the campaign with this ID (as for one removed by hand)
  failRemove = false; // Google refuses every remove
  next = 100;

  addExistingCampaign(name: string): string {
    const id = String(this.next++);
    this.campaigns.push({ id, resource: `customers/1/campaigns/${id}`, fields: { name }, budgetMicros: 0, locations: [], languages: [], labels: [], removed: false });
    return id;
  }
  // A campaign as an account already has it (not made by this app): for the bid, pause and enable tests.
  // Bids are in the account's currency (4.5 = 4,500,000 micros).
  addAccountCampaign(spec: { name: string; strategy?: 'max_clicks' | 'manual' | 'target_cpa'; limit?: number; portfolio?: boolean; paused?: boolean; display?: boolean; groups: { name: string; bid?: number; keywordBid?: boolean; ads: (string | { url: string; paused?: boolean })[] }[] }): { id: string; groups: string[]; ads: string[] } {
    const id = String(this.next++);
    const strategy = spec.strategy ?? 'max_clicks';
    const fields: Record<string, any> = {
      name: spec.name,
      status: spec.paused ? enums.CampaignStatus.PAUSED : enums.CampaignStatus.ENABLED,
      advertising_channel_type: spec.display ? enums.AdvertisingChannelType.DISPLAY : enums.AdvertisingChannelType.SEARCH,
      bidding_strategy_type: strategy === 'max_clicks' ? enums.BiddingStrategyType.TARGET_SPEND : strategy === 'manual' ? enums.BiddingStrategyType.MANUAL_CPC : enums.BiddingStrategyType.TARGET_CPA,
    };
    if (strategy === 'max_clicks' && spec.limit !== undefined) fields.target_spend = { cpc_bid_ceiling_micros: Math.round(spec.limit * 1_000_000) };
    if (spec.portfolio) fields.bidding_strategy = 'customers/1/biddingStrategies/77';
    this.campaigns.push({ id, resource: `customers/1/campaigns/${id}`, fields, budgetMicros: 0, locations: [], languages: [], labels: [], removed: false });
    const groups: string[] = [];
    const ads: string[] = [];
    for (const g of spec.groups) {
      const groupId = String(this.next++);
      groups.push(groupId);
      this.adGroups.push({ id: groupId, name: g.name, campaignId: id, cpc: g.bid === undefined ? undefined : Math.round(g.bid * 1_000_000), keywordBid: g.keywordBid });
      for (const a of g.ads) {
        const adId = String(this.next++);
        ads.push(adId);
        this.ads.push({ id: adId, adGroupId: groupId, url: typeof a === 'string' ? a : a.url, headlines: [], status: typeof a !== 'string' && a.paused ? enums.AdGroupAdStatus.PAUSED : enums.AdGroupAdStatus.ENABLED });
      }
    }
    return { id, groups, ads };
  }
  campaignOf(id: string): FakeCampaign {
    return this.campaigns.find((c) => c.id === id)!;
  }
  limitOf(id: string): number | undefined {
    const micros = this.campaignOf(id).fields.target_spend?.cpc_bid_ceiling_micros;
    return micros === undefined ? undefined : micros / 1_000_000;
  }
  strategyOf(c: FakeCampaign): number {
    return c.fields.bidding_strategy_type ?? (c.fields.target_spend ? enums.BiddingStrategyType.TARGET_SPEND : enums.BiddingStrategyType.MANUAL_CPC);
  }
  live(): FakeCampaign[] {
    return this.campaigns.filter((c) => !c.removed && !String(c.fields.name).startsWith('Ads Buddy AI preflight test'));
  }

  async mutate(operations: Operation[], options?: { validateOnly?: boolean }) {
    for (const op of operations) {
      const message = { [`${op.entity}_operation`]: { [op.operation]: op.resource } };
      const problem = services.MutateOperation.verify(message);
      assert.equal(problem, null, `${op.entity} ${op.operation}: ${problem}`);
    }
    this.calls.push({ operations, validateOnly: !!options?.validateOnly });
    if (this.quotaLeft !== undefined && !options?.validateOnly) {
      if (operations.length > this.quotaLeft) throw new AdsError([{ index: undefined, message: 'Too many requests. Retry in 600 seconds.', code: 'quota_error.2' }], 'quota');
      this.quotaLeft -= operations.length;
    }
    if (this.failNext && this.failNext.times > 0 && !options?.validateOnly) {
      this.failNext.times--;
      if (this.failNext.kind === 'quota') throw new AdsError([{ index: undefined, message: 'Too many requests. Retry in 600 seconds.', code: 'quota_error.2' }], 'quota');
      if (this.failNext.kind === 'campaign') throw new AdsError([{ index: 1, message: 'Something is wrong with the campaign.', code: 'campaign_error.9' }], 'campaign');
      throw new AdsError([{ index: undefined, message: 'Multiple requests were attempting to modify the same resource at once. Retry the request.', code: 'database_error.2' }], 'db');
    }
    const failures = operations.flatMap((op, index) => {
      const r = op.resource as any;
      if (op.entity === 'ad_group_ad' && op.operation === 'create' && r.ad.final_urls[0] === this.failAdUrl) return [{ index, message: 'A policy was violated.', code: 'policy_violation_error.2' }];
      if (op.entity === 'ad_group_ad' && op.operation === 'create' && this.failPath && r.ad.responsive_search_ad.path1 === this.failPath) return [{ index, message: 'The path is not allowed.', code: 'ad_error.44' }];
      if (op.entity === 'ad_group_criterion' && r.keyword?.text === this.failKeyword) return [{ index, message: 'Keyword not allowed.', code: 'policy_violation_error.2' }];
      if (op.operation === 'update' && this.failResource && r.resource_name === this.failResource) return [{ index, message: 'The bid is not allowed.', code: 'bidding_error.17' }];
      if (op.entity === 'campaign' && op.operation === 'update' && this.failUpdateOf && String(r.resource_name).endsWith(`/${this.failUpdateOf}`)) return [{ index, message: 'Resource was not found.', code: 'mutate_error.3' }];
      if (op.operation === 'remove' && this.failRemove && !String(op.resource).includes('preflight')) return [{ index, message: 'The operation is not allowed for removed resources.', code: 'operation_access_denied_error.11' }];
      if (op.entity === 'campaign' && op.operation === 'create' && this.campaigns.some((c) => !c.removed && c.fields.name === r.name)) {
        return [{ index, message: 'Duplicate campaign name.', code: 'campaign_error.12' }];
      }
      return [];
    });
    if (failures.length > 0) throw new AdsError(failures, 'rejected');
    if (options?.validateOnly) return operations.map(() => '');

    const temp = new Map<string, string>();
    const real = (name: string) => temp.get(name) ?? name;
    return operations.map((op) => {
      if (op.operation === 'remove') {
        const name = op.resource as string;
        const campaign = this.campaigns.find((c) => c.resource === name);
        if (campaign) campaign.removed = true;
        this.budgets.delete(name);
        return name;
      }
      const r = op.resource as Record<string, any>;
      if (op.operation === 'update' && op.entity === 'ad_group') {
        const group = this.adGroups.find((g) => g.id === String(r.resource_name).split('/').pop())!;
        if (r.cpc_bid_micros !== undefined) group.cpc = r.cpc_bid_micros;
        if (r.status !== undefined) group.status = r.status;
        return r.resource_name;
      }
      if (op.operation === 'update' && op.entity === 'ad_group_ad') {
        const [groupId, adId] = String(r.resource_name).split('/').pop()!.split('~');
        const ad = this.ads.find((a) => a.id === adId && a.adGroupId === groupId)!;
        if (r.status !== undefined) ad.status = r.status;
        return r.resource_name;
      }
      if (op.operation === 'update') {
        const campaign = this.campaigns.find((c) => c.id === String(r.resource_name).split('/').pop())!;
        Object.assign(campaign.fields, { ...r, resource_name: campaign.resource });
        return r.resource_name;
      }
      const id = String(this.next++);
      switch (op.entity) {
        case 'label': {
          const resource = `customers/1/labels/${id}`;
          this.labels.set(r.name, resource);
          return resource;
        }
        case 'campaign_budget': {
          const resource = `customers/1/campaignBudgets/${id}`;
          temp.set(r.resource_name, resource);
          this.budgets.set(resource, r.amount_micros);
          return resource;
        }
        case 'campaign': {
          const resource = `customers/1/campaigns/${id}`;
          temp.set(r.resource_name, resource);
          this.campaigns.push({ id, resource, fields: { ...r }, budgetMicros: this.budgets.get(real(r.campaign_budget)) ?? 0, locations: [], languages: [], labels: [], removed: false, budget: real(r.campaign_budget) });
          return resource;
        }
        case 'campaign_criterion': {
          const campaign = this.campaigns.find((c) => c.resource === real(r.campaign))!;
          if (r.location) campaign.locations.push(r.location.geo_target_constant);
          if (r.language) campaign.languages.push(r.language.language_constant);
          return `customers/1/campaignCriteria/${campaign.id}~${id}`;
        }
        case 'campaign_label': {
          const campaign = this.campaigns.find((c) => c.resource === real(r.campaign))!;
          campaign.labels.push(r.label);
          return `customers/1/campaignLabels/${campaign.id}~${id}`;
        }
        case 'ad_group': {
          const resource = `customers/1/adGroups/${id}`;
          temp.set(r.resource_name, resource);
          this.adGroups.push({ id, name: r.name, campaignId: real(r.campaign).split('/').pop()! });
          return resource;
        }
        case 'ad_group_criterion': {
          const adGroupId = real(r.ad_group).split('/').pop()!;
          this.keywords.push({ adGroupId, text: r.keyword.text, matchType: r.keyword.match_type });
          return `customers/1/adGroupCriteria/${adGroupId}~${id}`;
        }
        case 'ad_group_ad': {
          const adGroupId = real(r.ad_group).split('/').pop()!;
          this.ads.push({ id, adGroupId, url: r.ad.final_urls[0], headlines: r.ad.responsive_search_ad.headlines.map((h: any) => h.text), path1: r.ad.responsive_search_ad.path1, path2: r.ad.responsive_search_ad.path2 });
          return `customers/1/adGroupAds/${adGroupId}~${id}`;
        }
        default:
          throw new Error(`fake: unknown entity ${op.entity}`);
      }
    });
  }

  async query(gaql: string): Promise<Record<string, any>[]> {
    this.queries.push(gaql);
    const quoted = [...gaql.matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1].replace(/\\'/g, "'"));
    // ---------- the Bids page's queries ----------
    const inList = (field: string) => (gaql.match(new RegExp(`${field.replace(/\./g, '\\.')} IN \\(([^)]*)\\)`))?.[1] ?? '').split(',').map((x) => x.trim());
    const campaignRow = (c: FakeCampaign) => ({ id: c.id, name: c.fields.name, status: c.fields.status ?? enums.CampaignStatus.ENABLED, advertising_channel_type: c.fields.advertising_channel_type ?? enums.AdvertisingChannelType.SEARCH, bidding_strategy_type: this.strategyOf(c), bidding_strategy: c.fields.bidding_strategy, target_spend: c.fields.target_spend });
    if (gaql.startsWith('SELECT ad_group_ad.ad.id, ad_group_ad.ad.final_urls, ad_group_ad.status, ad_group.id')) {
      return this.ads.flatMap((a) => {
        const g = this.adGroups.find((x) => x.id === a.adGroupId)!;
        const c = this.campaignOf(g.campaignId);
        if (c.removed) return [];
        return [{ ad_group_ad: { ad: { id: a.id, final_urls: [a.url] }, status: a.status ?? enums.AdGroupAdStatus.ENABLED }, ad_group: { id: g.id, name: g.name, status: g.status ?? enums.AdGroupStatus.ENABLED, cpc_bid_micros: g.cpc ?? 0 }, campaign: campaignRow(c) }];
      });
    }
    if (gaql.includes('ad_group_criterion.cpc_bid_micros > 0')) return this.adGroups.filter((g) => g.keywordBid).map((g) => ({ ad_group: { id: g.id } }));
    if (gaql.startsWith('SELECT campaign.id, campaign.status, campaign.bidding_strategy_type')) {
      const wanted = inList('campaign.id');
      return this.campaigns.filter((c) => !c.removed && wanted.includes(c.id)).map((c) => ({ campaign: campaignRow(c) }));
    }
    if (gaql.startsWith('SELECT ad_group.id, ad_group.status, ad_group.cpc_bid_micros')) {
      const wanted = inList('ad_group.id');
      return this.adGroups.filter((g) => wanted.includes(g.id) && !this.campaignOf(g.campaignId).removed).map((g) => ({ ad_group: { id: g.id, status: g.status ?? enums.AdGroupStatus.ENABLED, cpc_bid_micros: g.cpc ?? 0 }, campaign: { bidding_strategy_type: this.strategyOf(this.campaignOf(g.campaignId)) } }));
    }
    if (gaql.startsWith('SELECT ad_group.id, ad_group_ad.ad.id, ad_group_ad.status FROM ad_group_ad')) {
      const wanted = inList('ad_group_ad.ad.id');
      return this.ads.filter((a) => wanted.includes(a.id)).map((a) => ({ ad_group: { id: a.adGroupId }, ad_group_ad: { ad: { id: a.id }, status: a.status ?? enums.AdGroupAdStatus.ENABLED } }));
    }
    if (gaql.includes('FROM customer')) return [{ customer: { currency_code: this.currency, auto_tagging_enabled: true, descriptive_name: 'Test account' } }];
    if (gaql.includes('FROM geo_target_constant')) {
      if (this.failLists) throw new AdsError([{ index: undefined, message: 'Not allowed for this customer.', code: 'authorization_error.2' }], 'lists');
      return Object.entries(this.countries).filter(([code]) => !gaql.includes('country_code IN') || quoted.includes(code)).map(([code, c]) => ({ geo_target_constant: { id: c.id, name: c.name, country_code: code } }));
    }
    if (gaql.includes('FROM language_constant')) {
      return Object.entries(this.languageList).filter(([code]) => !gaql.includes('code IN') || quoted.includes(code)).map(([code, c]) => ({ language_constant: { id: c.id, name: c.name, code } }));
    }
    if (gaql.includes('FROM label')) return this.labels.has(quoted[0]) ? [{ label: { resource_name: this.labels.get(quoted[0]), name: quoted[0] } }] : [];
    if (gaql.includes('FROM campaign_criterion')) {
      const c = this.campaigns.find((x) => x.resource === quoted[0])!;
      return [...c.locations.map((l) => ({ campaign_criterion: { location: { geo_target_constant: l } } })), ...c.languages.map((l) => ({ campaign_criterion: { language: { language_constant: l } } }))];
    }
    if (gaql.includes('FROM campaign_label')) return this.campaigns.find((x) => x.resource === quoted[0])!.labels.map((label) => ({ campaign_label: { label } }));
    if (gaql.includes('FROM campaign WHERE campaign.resource_name')) {
      const c = this.campaigns.find((x) => x.resource === quoted[0])!;
      return [{ campaign: c.fields, campaign_budget: { amount_micros: c.budgetMicros } }];
    }
    if (gaql.startsWith('SELECT campaign.resource_name, campaign.campaign_budget FROM campaign')) {
      const wanted = gaql.match(/campaign\.id IN \(([^)]*)\)/)![1].split(',').map((s) => s.trim());
      return this.campaigns.filter((c) => !c.removed && wanted.includes(c.id)).map((c) => ({ campaign: { resource_name: c.resource, campaign_budget: c.budget } }));
    }
    if (gaql.startsWith('SELECT campaign.id, campaign.name FROM campaign')) return this.campaigns.filter((c) => !c.removed).map((c) => ({ campaign: { id: c.id, name: c.fields.name } }));
    const ids = (gaql.match(/campaign\.id IN \(([^)]*)\)/)?.[1] ?? gaql.match(/campaign\.id = (\d+)/)?.[1] ?? '').split(',').map((s) => s.trim());
    const groupIds = new Set(this.adGroups.filter((g) => ids.includes(g.campaignId)).map((g) => g.id));
    if (gaql.includes('FROM ad_group_criterion')) {
      return this.keywords.filter((k) => groupIds.has(k.adGroupId)).map((k) => ({ ad_group: { name: this.adGroups.find((g) => g.id === k.adGroupId)!.name }, ad_group_criterion: { keyword: { text: k.text } } }));
    }
    if (gaql.includes('policy_summary')) {
      return this.ads.filter((a) => groupIds.has(a.adGroupId)).map((a) => ({ ad_group_ad: { ad: { id: a.id }, policy_summary: { approval_status: 'APPROVED', review_status: 'REVIEWED', policy_topic_entries: [] } } }));
    }
    if (gaql.includes('FROM ad_group_ad')) return this.ads.filter((a) => groupIds.has(a.adGroupId)).map((a) => ({ ad_group: { id: a.adGroupId }, ad_group_ad: { ad: { id: a.id, final_urls: [a.url] } } }));
    if (gaql.includes('FROM ad_group WHERE')) return this.adGroups.filter((g) => ids.includes(g.campaignId)).map((g) => ({ ad_group: { id: g.id, name: g.name } }));
    if (gaql.includes('campaign.serving_status')) return this.campaigns.filter((c) => ids.includes(c.id)).map((c) => ({ campaign: { id: c.id, status: c.fields.status, serving_status: 2 } }));
    throw new Error(`fake: unexpected query ${gaql}`);
  }
}
