import { getLogLevel, setLogLevel } from "@cloudflare/cli-shared-helpers";
import { getDockerPath, UserError } from "@cloudflare/workers-utils";
import { fillOpenAPIConfiguration } from "../cloudchamber/common";
import { containersScope } from "../containers";
import { buildContainer } from "../containers/build";
import { apply } from "../containers/deploy";
import { runWithLogLevel } from "../logger";
import type {
	ContainerNormalizedConfig,
	ImageURIConfig,
} from "@cloudflare/containers-shared";
import type { DeploymentResource } from "@cloudflare/deploy-helpers";
import type { Config } from "@cloudflare/workers-utils";

/**
 * Build and apply the container applications validated by
 * `@cloudflare/deploy-helpers`'s `preview()` (via `getNormalizedContainerOptions`).
 * For each normalised container, register or update a Cloudchamber
 * application bound to the DO namespace_id resolved by the preview
 * deployment API.
 *
 * The DO namespace for a preview is provisioned by the workers control plane
 * and returned in the create-deployment response, so we read it directly from
 * `deployment.env` rather than re-fetching.
 */
export async function deployPreviewContainers(
	scopedConfig: Config,
	normalisedContainerConfig: ContainerNormalizedConfig[],
	deployment: DeploymentResource,
	options: { quiet: boolean }
): Promise<void> {
	if (!options.quiet) {
		return applyPreviewContainers(
			scopedConfig,
			normalisedContainerConfig,
			deployment
		);
	}

	// Two independent log levels gate stdout here. `logger` reads an
	// AsyncLocalStorage override and `@cloudflare/cli`'s `logRaw` reads module
	// level state, so lowering one leaves the other printing. Warnings and
	// errors write to stderr and are unaffected.
	const previousLogLevel = getLogLevel();
	setLogLevel("error");
	try {
		return await runWithLogLevel("error", () =>
			applyPreviewContainers(
				scopedConfig,
				normalisedContainerConfig,
				deployment
			)
		);
	} finally {
		setLogLevel(previousLogLevel);
	}
}

async function applyPreviewContainers(
	scopedConfig: Config,
	normalisedContainerConfig: ContainerNormalizedConfig[],
	deployment: DeploymentResource
): Promise<void> {
	await fillOpenAPIConfiguration(scopedConfig, containersScope);
	const dockerPath = getDockerPath();

	// Skip bindings carrying `script_name`. Those name a Durable Object
	// implemented by another Worker, which owns its own container application,
	// so their namespace belongs to that Worker. A preview may bind the same
	// class name both locally and cross-script, and since this map is keyed on
	// class name alone, an unfiltered cross-script entry could overwrite the
	// preview's own namespace_id and attach the container to the wrong storage.
	// `wrangler deploy` applies the same restriction (see containers/deploy.ts).
	const classNameToNamespaceId = new Map<string, string>();
	for (const binding of Object.values(deployment.env ?? {})) {
		if (
			binding.type === "durable_object_namespace" &&
			binding.class_name &&
			binding.namespace_id &&
			binding.script_name === undefined
		) {
			classNameToNamespaceId.set(binding.class_name, binding.namespace_id);
		}
	}

	for (const container of normalisedContainerConfig) {
		const namespaceId = classNameToNamespaceId.get(container.class_name);
		if (!namespaceId) {
			throw new UserError(
				`Could not deploy preview container application "${container.name}": the preview deployment API did not return a namespace_id for Durable Object class "${container.class_name}". This is likely a bug in Wrangler. Please file an issue.`,
				{
					telemetryMessage: "preview containers deploy missing do namespace id",
				}
			);
		}

		let imageRef;
		if ("dockerfile" in container) {
			// Docker rejects uppercase characters in an image repository name, and
			// a preview application name embeds the Durable Object class name
			// verbatim, which is conventionally PascalCase. Lowercase the name for
			// the local image tag only. `apply` below needs the exact application
			// name, which the control plane matches on when reconciling previews.
			imageRef = await buildContainer(
				{ ...container, name: container.name.toLowerCase() },
				deployment.id,
				false,
				dockerPath,
				// `preview()` already verified Docker before creating the
				// deployment, so skip the redundant per-container check.
				false
			);
		} else {
			imageRef = { newTag: (container as ImageURIConfig).image_uri };
		}

		await apply(
			{ imageRef, durable_object_namespace_id: namespaceId },
			container,
			scopedConfig
		);
	}
}
