export function createOneTimeHomeLanding(opened: { pathname: string; search: string }) {
  let undecided = (opened.pathname === "/" || opened.pathname === "/app") && !opened.search;
  return (projectsOn: boolean) => {
    const goes = undecided && projectsOn;
    undecided = false;
    return goes;
  };
}
