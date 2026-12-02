CREATE TABLE `oauth_resource` (
	`id` text PRIMARY KEY NOT NULL,
	`identifier` text NOT NULL,
	`name` text NOT NULL,
	`access_token_ttl` integer,
	`refresh_token_ttl` integer,
	`signing_algorithm` text,
	`signing_key_id` text,
	`allowed_scopes` text,
	`custom_claims` text,
	`dpop_bound_access_tokens_required` integer DEFAULT false,
	`disabled` integer DEFAULT false,
	`created_at` integer,
	`updated_at` integer,
	`policy_version` integer DEFAULT 1,
	`metadata` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `oauth_resource_identifier_unique` ON `oauth_resource` (`identifier`);
--> statement-breakpoint
CREATE TABLE `oauth_client_assertion` (
	`id` text PRIMARY KEY NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `oauth_client_resource` (
	`id` text PRIMARY KEY NOT NULL,
	`client_id` text NOT NULL,
	`resource_id` text NOT NULL,
	`metadata` text,
	`created_at` integer,
	FOREIGN KEY (`client_id`) REFERENCES `oauth_client`(`client_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`resource_id`) REFERENCES `oauth_resource`(`identifier`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `oauthClientResource_clientId_resourceId_uidx` ON `oauth_client_resource` (`client_id`,`resource_id`);
--> statement-breakpoint
CREATE INDEX `oauthClientResource_clientId_idx` ON `oauth_client_resource` (`client_id`);
--> statement-breakpoint
CREATE INDEX `oauthClientResource_resourceId_idx` ON `oauth_client_resource` (`resource_id`);
--> statement-breakpoint
ALTER TABLE `oauth_access_token` ADD `authorization_code_id` text;
--> statement-breakpoint
ALTER TABLE `oauth_access_token` ADD `resources` text;
--> statement-breakpoint
ALTER TABLE `oauth_access_token` ADD `requested_user_info_claims` text;
--> statement-breakpoint
ALTER TABLE `oauth_access_token` ADD `revoked` integer;
--> statement-breakpoint
ALTER TABLE `oauth_access_token` ADD `confirmation` text;
--> statement-breakpoint
CREATE INDEX `oauthAccessToken_clientId_idx` ON `oauth_access_token` (`client_id`);
--> statement-breakpoint
CREATE INDEX `oauthAccessToken_sessionId_idx` ON `oauth_access_token` (`session_id`);
--> statement-breakpoint
CREATE INDEX `oauthAccessToken_userId_idx` ON `oauth_access_token` (`user_id`);
--> statement-breakpoint
CREATE INDEX `oauthAccessToken_authorizationCodeId_idx` ON `oauth_access_token` (`authorization_code_id`);
--> statement-breakpoint
CREATE INDEX `oauthAccessToken_refreshId_idx` ON `oauth_access_token` (`refresh_id`);
--> statement-breakpoint
ALTER TABLE `oauth_client` ADD `client_discovery_id` text;
--> statement-breakpoint
ALTER TABLE `oauth_client` ADD `client_credentials_scopes` text DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE `oauth_client` ADD `backchannel_logout_uri` text;
--> statement-breakpoint
ALTER TABLE `oauth_client` ADD `backchannel_logout_session_required` integer;
--> statement-breakpoint
ALTER TABLE `oauth_client` ADD `application_type` text;
--> statement-breakpoint
ALTER TABLE `oauth_client` ADD `jwks` text;
--> statement-breakpoint
ALTER TABLE `oauth_client` ADD `jwks_uri` text;
--> statement-breakpoint
ALTER TABLE `oauth_client` ADD `dpop_bound_access_tokens` integer DEFAULT false;
--> statement-breakpoint
CREATE INDEX `oauthClient_userId_idx` ON `oauth_client` (`user_id`);
--> statement-breakpoint
ALTER TABLE `oauth_consent` ADD `resources` text;
--> statement-breakpoint
ALTER TABLE `oauth_consent` ADD `requested_user_info_claims` text;
--> statement-breakpoint
CREATE INDEX `oauthConsent_clientId_idx` ON `oauth_consent` (`client_id`);
--> statement-breakpoint
CREATE INDEX `oauthConsent_userId_idx` ON `oauth_consent` (`user_id`);
--> statement-breakpoint
ALTER TABLE `oauth_refresh_token` ADD `authorization_code_id` text;
--> statement-breakpoint
ALTER TABLE `oauth_refresh_token` ADD `resources` text;
--> statement-breakpoint
ALTER TABLE `oauth_refresh_token` ADD `requested_user_info_claims` text;
--> statement-breakpoint
ALTER TABLE `oauth_refresh_token` ADD `rotated_at` integer;
--> statement-breakpoint
ALTER TABLE `oauth_refresh_token` ADD `rotation_replay_response` text;
--> statement-breakpoint
ALTER TABLE `oauth_refresh_token` ADD `rotation_replay_expires_at` integer;
--> statement-breakpoint
ALTER TABLE `oauth_refresh_token` ADD `confirmation` text;
--> statement-breakpoint
CREATE UNIQUE INDEX `oauth_refresh_token_token_unique` ON `oauth_refresh_token` (`token`);
--> statement-breakpoint
CREATE INDEX `oauthRefreshToken_clientId_idx` ON `oauth_refresh_token` (`client_id`);
--> statement-breakpoint
CREATE INDEX `oauthRefreshToken_sessionId_idx` ON `oauth_refresh_token` (`session_id`);
--> statement-breakpoint
CREATE INDEX `oauthRefreshToken_userId_idx` ON `oauth_refresh_token` (`user_id`);
--> statement-breakpoint
CREATE INDEX `oauthRefreshToken_authorizationCodeId_idx` ON `oauth_refresh_token` (`authorization_code_id`);
--> statement-breakpoint
-- The seeded dashboard clients are browser applications using PKCE.
-- Keep the existing type and public columns during a rolling deployment.
UPDATE `oauth_client`
SET `application_type` = CASE `type`
    WHEN 'native' THEN 'native'
    WHEN 'web' THEN 'web'
    WHEN 'user-agent-based' THEN 'web'
END
WHERE `application_type` IS NULL
  AND `type` IN ('native', 'web', 'user-agent-based');
