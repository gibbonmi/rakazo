export function createOneTimeHomeLanding(opened: { pathname: string; search: string }) {
  let undecided = (opened.pathname === "/" || opened.pathname === "/app") && !opened.search;
  return (projectsOn: boolean) => {
    const goes = undecided && projectsOn;
    undecided = false;
    return goes;
  };
}

let landOnProjectsOnce: ReturnType<typeof createOneTimeHomeLanding> | null = null;

export function captureOpeningAddress(opened: { pathname: string; search: string }) {
  landOnProjectsOnce = createOneTimeHomeLanding(opened);
}

export function landsOnProjects(projectsOn: boolean) {
  return landOnProjectsOnce?.(projectsOn) ?? false;
}
