//! Operator-selected publications: independent of workspace membership and paid plans.
#[derive(PartialEq, Eq)]
pub(crate) struct PublicationSelection;
pub(crate) fn selected_publication() -> Option<PublicationSelection> { None }
