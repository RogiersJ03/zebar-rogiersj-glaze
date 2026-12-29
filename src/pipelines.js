import { devopsErrors } from './azure-devops.js';
import { callHelper } from './helper.js';
import { getInterval, isRunning } from './runs.js';
import { settings } from './settings.js';
import { createShared } from './shared.js';

export const pipelineErrors = {
  ...devopsErrors,
  'no-access': 'The token was rejected, or has no read access to Build.',
  'not-found': 'This project was not found. It may have a new name.',
};

async function callPipelines(pipelines) {
  try {
    return await callHelper({ pipelines });
  } catch (error) {
    console.error('Could not reach the pipelines.', error);
    return { error: 'unavailable' };
  }
}

// Both return an error code, or undefined when it worked.
export async function savePipeline({ organization, project, id, name }) {
  return (await callPipelines({ action: 'save', pipeline: { organization, project, id, name } })).error;
}

export async function removePipeline({ organization, id }) {
  return (await callPipelines({ action: 'remove', organization, id })).error;
}

// All pipelines that the tokens have access to, and what went wrong for each organization.
export function findPipelines() {
  return callPipelines({ action: 'find' });
}

export const isSamePipeline = (a, b) => (
  a.id === b.id && a.organization.toLowerCase() === b.organization.toLowerCase()
);

const getVersion = () => JSON.stringify([settings().azureDevops.pipelines, settings().azureDevops.organizations]);

// The chosen pipelines with their latest runs, a function to refresh them, and one to do that
// when it's time.
export function createPipelines() {
  const [state, refresh] = createShared('pipelines', async previous => {
    const version = getVersion();
    const { pipelines, error } = await callPipelines({ action: 'runs' });
    if (!pipelines) return { ...previous, version, error };
    return {
      version,
      pipelines: pipelines.map(pipeline => {
        // Keep showing the last known runs while Azure DevOps is unreachable.
        const last = previous.pipelines?.find(other => isSamePipeline(other, pipeline));
        return pipeline.error === 'unavailable' && last ? { ...pipeline, runs: last.runs } : pipeline;
      }),
    };
  });

  const refreshIfDue = () => refresh(state => {
    if (state.version !== getVersion()) return 0;
    return getInterval(
      settings().azureDevops.intervalSeconds,
      getRunningPipelines(state).length,
      getProjects(state).length,
    );
  });

  return [state, refresh, refreshIfDue];
}

const getPlace = ({ organization, project }) => `${organization}/${project}`;

// The projects of the chosen pipelines, each with what is wrong with it. An empty
// organization means all of them.
export function getProjects({ pipelines }, organization = '') {
  const projects = new Map();
  for (const pipeline of pipelines ?? []) {
    if (organization && pipeline.organization !== organization) continue;
    projects.set(getPlace(pipeline), { name: getPlace(pipeline), error: pipeline.error });
  }
  return [...projects.values()];
}

export function getPipelineRuns({ pipelines }, organization = '') {
  return (pipelines ?? [])
    .filter(pipeline => !organization || pipeline.organization === organization)
    .flatMap(pipeline => pipeline.runs.map(run => ({
      ...run,
      organization: pipeline.organization,
      project: pipeline.project,
      repo: getPlace(pipeline),
    })));
}

// What was running is no longer certain when Azure DevOps can't be reached.
export function getRunningPipelines({ pipelines, error }, organization) {
  if (error) return [];
  return getPipelineRuns({ pipelines: pipelines?.filter(pipeline => !pipeline.error) }, organization).filter(isRunning);
}
