use serde::{Deserialize, Serialize};

use super::{CommunityEndpointVisibility, ProxyListingPayload};

pub const COMMUNITY_ENDPOINT_CHANGE_DELAY_MS: f64 = 3.0 * 60.0 * 60.0 * 1000.0;

pub fn pending_community_endpoint_change_is_ready(pending_at_ms: Option<f64>, now_ms: f64) -> bool {
    pending_at_ms
        .is_some_and(|pending_at| now_ms >= pending_at + COMMUNITY_ENDPOINT_CHANGE_DELAY_MS)
}

pub fn effective_community_endpoint_visibility(
    visibility: CommunityEndpointVisibility,
    pending_visibility: Option<CommunityEndpointVisibility>,
    pending_at_ms: Option<f64>,
    now_ms: f64,
) -> CommunityEndpointVisibility {
    if pending_visibility.is_some()
        && pending_community_endpoint_change_is_ready(pending_at_ms, now_ms)
    {
        pending_visibility.unwrap()
    } else {
        visibility
    }
}

/// Apply only the delayed price policy. Credentials, modality, API selection,
/// fallbacks, and other newer settings remain those of `current`.
pub fn apply_pending_proxy_pricing(
    current: &ProxyListingPayload,
    pending: Option<&ProxyListingPayload>,
) -> ProxyListingPayload {
    let Some(pending) = pending else {
        return current.clone();
    };
    let mut result = current.clone();
    result.paid_only = pending.paid_only;
    result.image_pricing = pending.image_pricing;
    result.prices = pending.prices.clone();
    result
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyListingState {
    pub visibility: CommunityEndpointVisibility,
    pub payload: ProxyListingPayload,
    pub pending_visibility: Option<CommunityEndpointVisibility>,
    pub pending_payload: Option<ProxyListingPayload>,
    /// Milliseconds since the Unix epoch; `None` represents a null Date.
    pub pending_at_ms: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingProxyListingChange {
    pub effective_at_ms: f64,
    pub visibility: Option<CommunityEndpointVisibility>,
    pub payload: Option<ProxyListingPayload>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveProxyListing {
    pub pending_ready: bool,
    pub visibility: CommunityEndpointVisibility,
    pub payload: ProxyListingPayload,
    pub pending: Option<PendingProxyListingChange>,
}

pub fn resolve_effective_proxy_listing(
    state: &ProxyListingState,
    now_ms: f64,
) -> EffectiveProxyListing {
    let pending_ready = pending_community_endpoint_change_is_ready(state.pending_at_ms, now_ms);
    let has_pending = state.pending_at_ms.is_some()
        && (state.pending_visibility.is_some() || state.pending_payload.is_some());
    let visibility = if pending_ready && state.pending_visibility.is_some() {
        state.pending_visibility.unwrap()
    } else {
        state.visibility
    };
    let payload = if pending_ready {
        apply_pending_proxy_pricing(&state.payload, state.pending_payload.as_ref())
    } else {
        state.payload.clone()
    };
    let pending = if !pending_ready && has_pending {
        Some(PendingProxyListingChange {
            effective_at_ms: state.pending_at_ms.unwrap() + COMMUNITY_ENDPOINT_CHANGE_DELAY_MS,
            visibility: state.pending_visibility,
            payload: state.pending_payload.clone(),
        })
    } else {
        None
    };
    EffectiveProxyListing {
        pending_ready,
        visibility,
        payload,
        pending,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::community_endpoints::{
        CommunityEndpointApi, CommunityEndpointImagePricing, CommunityEndpointModality,
        CommunityEndpointPrices,
    };
    use crate::domain::ModelInputModality;
    use crate::Field;

    fn payload(price: f64) -> ProxyListingPayload {
        ProxyListingPayload {
            bearer_token_ciphertext: "current-secret".to_string(),
            api: Field::Value(CommunityEndpointApi::ChatCompletions),
            paid_only: false,
            modality: CommunityEndpointModality::Text,
            image_pricing: CommunityEndpointImagePricing::Request,
            input_modalities: vec![ModelInputModality::Text],
            per_user_rpm: Field::Null,
            fallbacks: vec![],
            advertised: Field::Undefined,
            prices: CommunityEndpointPrices {
                prompt_text_price: price,
                ..Default::default()
            },
        }
    }

    #[test]
    fn pending_changes_become_effective_only_after_the_delay() {
        assert!(!pending_community_endpoint_change_is_ready(
            Some(0.0),
            COMMUNITY_ENDPOINT_CHANGE_DELAY_MS - 1.0
        ));
        assert!(pending_community_endpoint_change_is_ready(
            Some(0.0),
            COMMUNITY_ENDPOINT_CHANGE_DELAY_MS
        ));
        assert!(!pending_community_endpoint_change_is_ready(None, 0.0));
        assert_eq!(
            effective_community_endpoint_visibility(
                CommunityEndpointVisibility::Private,
                Some(CommunityEndpointVisibility::Public),
                Some(0.0),
                COMMUNITY_ENDPOINT_CHANGE_DELAY_MS,
            ),
            CommunityEndpointVisibility::Public
        );
    }

    #[test]
    fn resolution_preserves_current_credentials_and_delays_pending_pricing() {
        let current = payload(1.0);
        let mut pending = payload(9.0);
        pending.bearer_token_ciphertext = "pending-secret".to_string();
        pending.paid_only = true;
        let state = ProxyListingState {
            visibility: CommunityEndpointVisibility::Private,
            payload: current,
            pending_visibility: Some(CommunityEndpointVisibility::Public),
            pending_payload: Some(pending),
            pending_at_ms: Some(1_000.0),
        };
        let before = resolve_effective_proxy_listing(&state, 1_000.0);
        assert!(!before.pending_ready);
        assert_eq!(before.payload.prices.prompt_text_price, 1.0);
        assert_eq!(
            before.pending.as_ref().unwrap().effective_at_ms,
            1_000.0 + COMMUNITY_ENDPOINT_CHANGE_DELAY_MS
        );
        let after =
            resolve_effective_proxy_listing(&state, 1_000.0 + COMMUNITY_ENDPOINT_CHANGE_DELAY_MS);
        assert!(after.pending_ready);
        assert_eq!(after.visibility, CommunityEndpointVisibility::Public);
        assert_eq!(after.payload.prices.prompt_text_price, 9.0);
        assert!(after.payload.paid_only);
        assert_eq!(after.payload.bearer_token_ciphertext, "current-secret");
        assert!(after.pending.is_none());
    }
}
