/**
 * Where opening the app starts. A page opened at the app's home starts on Projects when the lab is
 * on. The choice is made once per page load, when the account is first read, so turning Projects on
 * later or going back to the chats never moves anyone.
 */
export function createHomeLanding(opened: { pathname: string; search: string }) {
  let undecided = (opened.pathname === "/" || opened.pathname === "/app") && !opened.search;
  return (projectsOn: boolean) => {
    const goes = undecided && projectsOn;
    undecided = false;
    return goes;
  };
}
