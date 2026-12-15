# Config Relay MVP

## Deployment and access

Deploy one private ChatGPT Site with its default URL and a D1 database. The owner manages the application by signing in with ChatGPT or calling the administrative HTTP API with a revocable key. Requests made outside a browser use Sites service access and a separate application key that determines the caller's permissions.

The owner registers Devices manually. The Device key is shown when issued. The owner can revoke or replace it while retaining the Device ID, Assignments, and history. A Device can read only its own Assignments and submit only its own reports.

## Data and management

- **Configuration.** Stores a name, the current JSON, the version number, and the update time. Updating the settings advances the version. The system keeps only the current JSON body.
- **Device.** Stores a name, access status, and Last Contact, the time of its most recent authenticated request.
- **Assignment.** Links one Configuration to one Device. The same Configuration can be assigned to multiple Devices. Each Assignment records the last successfully applied version and when the Device applied it.
- **Application Failures.** Records are kept for 30 days and are available through the UI and API. Identical failures are grouped by Device, Assignment, Configuration Version, and error. Each record shows the error code, a brief message, the first and last attempt times, and the repeat count. Reports contain diagnostic details and omit tokens, Configuration values, and full script output.

The owner can create, view, update, and archive Configurations through the UI and HTTP API. Both interfaces also let the owner manage Devices and Assignments and view synchronization results. Archiving takes a record out of active synchronization while retaining its application records. Archiving a Device revokes its key.

## Synchronization

1. A Device polls the API at a configurable interval, once per minute by default. When its known Assignments and versions match the current state, the API returns a short response.
2. When something changes, the Device receives the current Assignments and Configuration Versions. A local script validates the JSON and applies the settings. The Device can apply the latest version directly.
3. The Device reports the result for a specific Assignment and version. A successful report updates the applied version. A duplicate report for the same attempt counts once. A late report for an older version leaves the newer applied version in place.
4. The system records failures and retains the last successfully applied version. After a successful retry, the failure remains available in the history. The UI shows the desired and applied versions, the application time, Last Contact, and the error from the current attempt.

Removing an Assignment stops delivery of the Configuration and leaves the applied settings on the Device. To disable those settings, the owner sends the appropriate JSON and waits for confirmation before removing the Assignment.

## Acceptance criteria

- The owner manages a test Configuration in the browser and through administrative HTTP requests. A separate CLI is outside the MVP scope.
- One real Device accesses the published private Site without a browser, retrieves test JSON containing no secrets, applies an update, and confirms the version.
- After an intentionally triggered failure, the UI shows the last successfully applied version, the error, and Last Contact. The error is also available through the API. A successful retry clears the current failure and retains the record in the history.
- A Device key grants only Device permissions. The API rejects requests using a revoked Device key.
